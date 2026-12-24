import { readFileSync } from "node:fs";

import { CapabilityRegistry, ExecutionContext, Forbidden, UpstreamUnavailable, ValidationError, Actor } from "@portico/runtime";
import { loadContract } from "@portico/contract";
import { importJWK, jwtVerify } from "jose";
import { beforeAll, describe, expect, it } from "vitest";

import {
  DELEGATION_TYP,
  DelegationSigner,
  HOSPITAL_SEARCH,
  KF_ADAPTER_REF,
  KF_CONTRACT_FILES,
  KfHospitalSearchAdapter,
  MAX_RESPONSE_BYTES,
  kfAdapterFromEnv,
  normalizeKfBaseUrl,
} from "../src/index.ts";
import type { FetchLike } from "../src/index.ts";
import { es256Pair } from "./keys.ts";
import type { TestKeyPair } from "./keys.ts";

const BASE = "http://127.0.0.1:3000";
const ENDPOINT = `${BASE}/portico/v1/kf.hospital.search`;

let pair: TestKeyPair;
let signer: DelegationSigner;

beforeAll(async () => {
  pair = await es256Pair();
  signer = await DelegationSigner.fromPrivateJwk(pair.privateJwk, { audience: "platform_management_api" });
});

interface Captured {
  url: string;
  init: RequestInit;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

function fakeFetch(reply: () => Response | Promise<Response>): { fetch: FetchLike; calls: Captured[] } {
  const calls: Captured[] = [];
  return {
    calls,
    fetch: async (url, init) => {
      calls.push({ url, init });
      return reply();
    },
  };
}

function context(params: Record<string, unknown>, options: { signal?: AbortSignal; subject?: string } = {}): ExecutionContext {
  return new ExecutionContext({
    actor: new Actor({
      subjectId: options.subject ?? "0020500001",
      displayName: "测试业务员",
      orgId: "org-demo",
      roles: ["kf-sales"],
      permissions: ["kf.hospital.read"],
      scope: {},
    }),
    contract: null,
    params,
    dataScope: {},
    idempotencyKey: null,
    traceId: "trc_0123abcd",
    deadlineMs: 8000,
    signal: options.signal ?? new AbortController().signal,
  });
}

function adapter(fetch: FetchLike, timeoutMs?: number): KfHospitalSearchAdapter {
  return new KfHospitalSearchAdapter({ baseUrl: `${BASE}/`, signer, fetch, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
}

const ROW = {
  code: "0000100001",
  name: "某市人民医院",
  province_name: "广东省",
  city: "广州市",
  county: "",
  type: "公立医院",
  hospital_level: "三级甲等",
  sk_level: "A",
  gk_level: null,
  address: "某路 1 号",
};

function ok(rows: unknown[], total = rows.length): Response {
  return json(200, { ok: true, data: { rows, total } });
}

function bodyOf(call: Captured | undefined): Record<string, unknown> {
  const body = call?.init.body;
  if (typeof body !== "string") {
    throw new Error("请求体应当是 JSON 字符串");
  }
  return JSON.parse(body) as Record<string, unknown>;
}

function headerOf(call: Captured | undefined, name: string): string {
  return new Headers(call?.init.headers).get(name) ?? "";
}

describe("kf.hospital.search 契约", () => {
  it("能通过严格校验并注册", () => {
    const contracts = KF_CONTRACT_FILES.map((path) => loadContract(path));
    const registry = new CapabilityRegistry();
    registry.registerAll(contracts, { publish: true });
    const contract = registry.latest(HOSPITAL_SEARCH);
    expect(contract?.adapterRef).toBe(KF_ADAPTER_REF);
    expect(contract?.requiresDataScope).toBe(false);
    expect(contract?.scopeEnforcedBy).toBe("source_system");
    expect(contract?.dataClassification).toBe("internal");
  });

  it("出参字段与适配器的白名单一致", () => {
    const raw = JSON.parse(readFileSync(KF_CONTRACT_FILES[0] ?? "", "utf8")) as {
      output_schema: { properties: { rows: { items: { properties: Record<string, unknown> } } } };
    };
    expect(Object.keys(raw.output_schema.properties.rows.items.properties).sort()).toEqual(Object.keys(ROW).sort());
  });
});

describe("KfHospitalSearchAdapter：请求", () => {
  it("只转发契约里的参数；身份只取 actor，参数里冒充的工号不会转发", async () => {
    const fake = fakeFetch(() => ok([]));
    await adapter(fake.fetch).execute(
      context({ name: "人民", province_name: "广东省", sub: "0000000001", JobNumber: "0000000001", uid: "x", limit: 5 }),
    );
    const call = fake.calls[0];
    expect(call?.url).toBe(ENDPOINT);
    expect(call?.init.method).toBe("POST");
    expect(call?.init.redirect).toBe("error");
    expect(bodyOf(call)).toEqual({ name: "人民", province_name: "广东省", limit: 5 });
    expect(headerOf(call, "x-portico-trace-id")).toBe("trc_0123abcd");
  });

  it("没给 limit 时按 20 条请求", async () => {
    const fake = fakeFetch(() => ok([]));
    await adapter(fake.fetch).execute(context({}));
    expect(bodyOf(fake.calls[0])).toEqual({ limit: 20 });
  });

  it("委托令牌：sub 是 actor、cap 是本能力、trc 是本次 trace，60 秒内过期", async () => {
    const fake = fakeFetch(() => ok([]));
    await adapter(fake.fetch).execute(context({ sub: "0000000001" }, { subject: "0020500009" }));
    const authorization = headerOf(fake.calls[0], "authorization");
    const scheme = "Bear" + "er ";
    expect(authorization.startsWith(scheme)).toBe(true);
    const { payload, protectedHeader } = await jwtVerify(
      authorization.slice(scheme.length),
      await importJWK(pair.publicJwk, "ES256"),
      { issuer: "portico", audience: "platform_management_api", typ: DELEGATION_TYP },
    );
    expect(protectedHeader.kid).toBe("portico-2026-12-24");
    expect(payload.sub).toBe("0020500009");
    expect(payload["cap"]).toBe("kf.hospital.search");
    expect(payload["trc"]).toBe("trc_0123abcd");
    expect((payload.exp ?? 0) - (payload.iat ?? 0)).toBeLessThanOrEqual(60);
  });
});

describe("KfHospitalSearchAdapter：响应映射", () => {
  it("只取约定字段，多余字段（电话、证书号）丢掉，空串当 null", async () => {
    const fake = fakeFetch(() => ok([{ ...ROW, Telephone: "020-12345678", CertificateCode: "X", _id: "abc" }], 7));
    const result = await adapter(fake.fetch).execute(context({}));
    expect(result).toEqual({ rows: [{ ...ROW, county: null }], total: 7, truncated: true });
  });

  it("全部返回时 truncated 为 false", async () => {
    const fake = fakeFetch(() => ok([ROW, { ...ROW, code: "0000100002" }]));
    expect((await adapter(fake.fetch).execute(context({})))["truncated"]).toBe(false);
  });

  it.each([
    { name: "缺 code", rows: [{ ...ROW, code: "" }], total: 1 },
    { name: "字段不是字符串", rows: [{ ...ROW, city: 12 }], total: 1 },
    { name: "字段超长", rows: [{ ...ROW, address: "x".repeat(201) }], total: 1 },
    { name: "行不是对象", rows: ["0000100001"], total: 1 },
    { name: "total 小于行数", rows: [ROW, ROW], total: 1 },
    { name: "total 不是整数", rows: [ROW], total: 1.5 },
  ])("形状不对（$name）→ 上游故障，不把原文给模型", async ({ rows, total }) => {
    const fake = fakeFetch(() => ok(rows, total));
    const error = await adapter(fake.fetch).execute(context({})).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UpstreamUnavailable);
    expect((error as Error).message).not.toContain("0000100001");
  });

  it("返回条数超过请求的 limit → 上游故障", async () => {
    const fake = fakeFetch(() => ok([ROW, ROW, ROW], 3));
    await expect(adapter(fake.fetch).execute(context({ limit: 2 }))).rejects.toBeInstanceOf(UpstreamUnavailable);
  });

  it("不是 JSON、不是 UTF-8、缺 ok、data 不对 → 上游故障", async () => {
    const replies: (() => Response)[] = [
      () => new Response("<html>502</html>", { status: 502, headers: { "content-type": "text/html" } }),
      () => new Response(new Uint8Array([0xff, 0xfe]), { status: 200, headers: { "content-type": "application/json" } }),
      () => json(200, { data: { rows: [], total: 0 } }),
      () => json(200, { ok: true, data: { rows: "x", total: 0 } }),
      () => json(500, { ok: true, data: { rows: [], total: 0 } }),
    ];
    for (const reply of replies) {
      await expect(adapter(fakeFetch(reply).fetch).execute(context({}))).rejects.toBeInstanceOf(UpstreamUnavailable);
    }
  });

  it("声明的或实际的响应体超过上限 → 上游故障", async () => {
    const declared = fakeFetch(() => json(200, { ok: true }, { "content-length": String(MAX_RESPONSE_BYTES + 1) }));
    await expect(adapter(declared.fetch).execute(context({}))).rejects.toBeInstanceOf(UpstreamUnavailable);
    const big = fakeFetch(
      () =>
        new Response(JSON.stringify({ ok: true, pad: "x".repeat(MAX_RESPONSE_BYTES) }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    await expect(adapter(big.fetch).execute(context({}))).rejects.toThrow(/无法识别/);
  });
});

describe("KfHospitalSearchAdapter：错误", () => {
  it.each([
    { code: "SUBJECT_UNKNOWN", type: Forbidden, message: /没有你的账号/ },
    { code: "SUBJECT_DISABLED", type: Forbidden, message: /已停用/ },
    { code: "NO_DATA_SCOPE", type: Forbidden, message: /查看范围/ },
    { code: "VALIDATION_ERROR", type: ValidationError, message: /查询条件/ },
    { code: "TOKEN_INVALID", type: UpstreamUnavailable, message: /委托令牌/ },
    { code: "INTERNAL", type: UpstreamUnavailable, message: /内部出错/ },
    { code: "SOMETHING_ELSE", type: UpstreamUnavailable, message: /无法识别/ },
  ])("旧系统返回 $code", async ({ code, type, message }) => {
    const fake = fakeFetch(() => json(403, { ok: false, error: { code, message: "旧系统原文：工号 0020500001 不存在" } }));
    const error = await adapter(fake.fetch).execute(context({})).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(type);
    expect((error as Error).message).toMatch(message);
    expect((error as Error).message).not.toContain("旧系统原文");
  });

  it("连不上 → 上游故障", async () => {
    const failing: FetchLike = () => Promise.reject(new TypeError("fetch failed"));
    await expect(adapter(failing).execute(context({}))).rejects.toBeInstanceOf(UpstreamUnavailable);
  });

  it("网关中止（ctx.signal）会传到请求上", async () => {
    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    const hanging: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        seen = init.signal ?? undefined;
        init.signal?.addEventListener("abort", () => {
          reject(new DOMException("aborted", "AbortError"));
        });
      });
    const pending = adapter(hanging).execute(context({}, { signal: controller.signal }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(UpstreamUnavailable);
    expect(seen?.aborted).toBe(true);
  });

  it("自己的超时也会中止请求", async () => {
    const hanging: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          reject(new DOMException("timeout", "TimeoutError"));
        });
      });
    await expect(adapter(hanging, 20).execute(context({}))).rejects.toBeInstanceOf(UpstreamUnavailable);
  });
});

describe("配置", () => {
  it("非本机地址必须 https；不能带账号、查询串", () => {
    expect(normalizeKfBaseUrl("https://kf.example.com/api/")).toBe("https://kf.example.com/api");
    expect(normalizeKfBaseUrl("http://localhost:3000")).toBe("http://localhost:3000");
    expect(() => normalizeKfBaseUrl("http://192.0.2.10:3000")).toThrow(/https/);
    expect(normalizeKfBaseUrl("http://192.0.2.10:3000", true)).toBe("http://192.0.2.10:3000");
    expect(() => normalizeKfBaseUrl("https://u:p@kf.example.com")).toThrow();
    expect(() => normalizeKfBaseUrl("https://kf.example.com/?a=1")).toThrow();
    expect(() => normalizeKfBaseUrl("ftp://kf.example.com")).toThrow();
    expect(() => normalizeKfBaseUrl("not a url")).toThrow();
  });

  it("没配地址时不接；配了地址没配私钥时报错", async () => {
    expect(await kfAdapterFromEnv({})).toBeNull();
    await expect(kfAdapterFromEnv({ PORTICO_KF_BASE_URL: "https://kf.example.com" })).rejects.toThrow(
      /PORTICO_DELEGATION_SIGNING_KEY/,
    );
    await expect(
      kfAdapterFromEnv({ PORTICO_KF_BASE_URL: "https://kf.example.com", PORTICO_DELEGATION_SIGNING_KEY: "{" }),
    ).rejects.toThrow(/JSON/);
    const built = await kfAdapterFromEnv({
      PORTICO_KF_BASE_URL: "https://kf.example.com",
      PORTICO_DELEGATION_SIGNING_KEY: JSON.stringify(pair.privateJwk),
    });
    expect(built?.ref).toBe(KF_ADAPTER_REF);
  });
});
