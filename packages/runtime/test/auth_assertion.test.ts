/**
 * `assertion` 模式（认证设计 §10.3）。
 *
 * 测试在进程内生成真实的 ES256 / Ed25519 密钥对，用 jose 签发断言，逐条覆盖：
 *   - 正常断言（含密钥轮换：两把公钥并存）；
 *   - 每一条拒绝规则：过期、iat 在未来、寿命过长、iss / aud / typ 不对、缺 kid、
 *     未知 kid、别人的私钥、alg=none、HS256 冒充、缺 jti / sub、声明格式不合规；
 *   - 配置期：私钥、对称密钥、RSA、kid 重复、alg 与曲线不符都在启动时拒绝；
 *   - 经真实 HTTP 的整条链路。
 *
 * 任何错误信息与日志里都不能出现断言原文。
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import type { JWK, JWTHeaderParameters } from "jose";

import {
  ASSERTION_TYP,
  AssertionAuthenticator,
  BEARER_CHALLENGE,
  GroupPolicy,
  IdentityBridge,
  PorticoMcpApp,
  Unauthorized,
  ValidationError,
  createAuthenticator,
  parseAssertionKeys,
  readAuthConfigFromEnv,
  startMcpServer,
  type AssertionPublicKey,
  type GatewayPort,
  type InvocationResult,
  type RunningMcpServer,
} from "../src/index.ts";
import { makeRegistry } from "./fixtures.ts";

const ISSUER = "https://bot.portico.test";
const AUDIENCE = "portico";

type PrivateKey = Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];

interface SigningKey {
  readonly alg: "ES256" | "EdDSA";
  readonly kid: string;
  readonly privateKey: PrivateKey;
  readonly publicJwk: JWK;
}

async function makeKey(alg: "ES256" | "EdDSA", kid: string): Promise<SigningKey> {
  const pair = await generateKeyPair(alg, alg === "EdDSA" ? { crv: "Ed25519" } : {});
  const exported = await exportJWK(pair.publicKey);
  // 只挑公钥字段：exportJWK 是否附带 ext / key_ops 取决于实现，配置解析会拒绝未知字段
  const publicJwk: JWK = { kid, alg };
  for (const field of ["kty", "crv", "x", "y"] as const) {
    const value = exported[field];
    if (typeof value === "string") {
      publicJwk[field] = value;
    }
  }
  return { alg, kid, privateKey: pair.privateKey, publicJwk };
}

let esKey: SigningKey;
let edKey: SigningKey;
/** 同一个 kid、但不是配置里那把钥匙：模拟攻击者自己生成的密钥。 */
let impostorKey: SigningKey;
let keys: AssertionPublicKey[];

beforeAll(async () => {
  esKey = await makeKey("ES256", "bot-es-1");
  edKey = await makeKey("EdDSA", "bot-ed-1");
  impostorKey = await makeKey("ES256", "bot-es-1");
  keys = parseAssertionKeys(JSON.stringify({ keys: [esKey.publicJwk, edKey.publicJwk] }));
});

function now(): number {
  return Math.floor(Date.now() / 1000);
}

function basePayload(): Record<string, unknown> {
  const issuedAt = now();
  return {
    iss: ISSUER,
    aud: AUDIENCE,
    sub: "U-1001",
    name: "华南销售",
    groups: ["portico-sales-south"],
    jti: "jti-0001",
    iat: issuedAt,
    exp: issuedAt + 300,
    src_platform: "dingtalk",
    src_userid: "ding-user-123",
  };
}

interface SignOptions {
  readonly key?: SigningKey;
  readonly payload?: Record<string, unknown>;
  readonly header?: Record<string, unknown>;
}

async function sign(options: SignOptions = {}): Promise<string> {
  const key = options.key ?? esKey;
  const header = options.header ?? { alg: key.alg, kid: key.kid, typ: ASSERTION_TYP };
  return new SignJWT(options.payload ?? basePayload())
    .setProtectedHeader(header as JWTHeaderParameters)
    .sign(key.privateKey);
}

function base64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function authenticator(): AssertionAuthenticator {
  return new AssertionAuthenticator({ issuer: ISSUER, audience: AUDIENCE, keys });
}

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

/** 断言被拒，返回原因类别；顺带确认错误信息里没有断言原文。 */
async function rejectionReason(token: string): Promise<string> {
  const error: unknown = await authenticator()
    .authenticate(bearer(token))
    .then(
      () => undefined,
      (caught: unknown) => caught,
    );
  expect(error, "本应被拒绝的断言通过了校验").toBeInstanceOf(Unauthorized);
  const unauthorized = error as Unauthorized;
  expect(unauthorized.message).not.toContain(token);
  expect(JSON.stringify(unauthorized.details)).not.toContain(token);
  const reason = unauthorized.details["reason"];
  return typeof reason === "string" ? reason : "";
}

// ---- 正常路径 ----

describe("assertion：正常断言", () => {
  it("ES256：sub、显示名、组都来自断言", async () => {
    const caller = await authenticator().authenticate(bearer(await sign()));
    expect(caller.subjectId).toBe("U-1001");
    expect(caller.displayName).toBe("华南销售");
    expect([...caller.groups]).toEqual(["portico-sales-south"]);
  });

  it("EdDSA：第二把公钥（轮换期新旧并存）同样可用", async () => {
    const caller = await authenticator().authenticate(bearer(await sign({ key: edKey })));
    expect(caller.subjectId).toBe("U-1001");
  });

  it("没有 name 时显示名用 sub；没有 groups 时为空组", async () => {
    const payload = basePayload();
    delete payload["name"];
    delete payload["groups"];
    const caller = await authenticator().authenticate(bearer(await sign({ payload })));
    expect(caller.displayName).toBe("U-1001");
    expect(caller.groups.size).toBe(0);
  });

  it("x-obot-* 头在 assertion 模式下不起作用", async () => {
    const caller = await authenticator().authenticate({
      ...bearer(await sign()),
      "x-obot-user-id": "U-9999",
      "x-obot-idp-groups": "portico-admin",
    });
    expect(caller.subjectId).toBe("U-1001");
    expect([...caller.groups]).toEqual(["portico-sales-south"]);
  });

  it("precheck 通过时返回 ok", async () => {
    const token = await sign();
    const result = await authenticator().precheck((name) =>
      name === "authorization" ? `Bearer ${token}` : "",
    );
    expect(result).toEqual({ ok: true });
  });
});

// ---- 拒绝规则 ----

describe("assertion：时间", () => {
  it("已过期：expired", async () => {
    const payload = { ...basePayload(), iat: now() - 700, exp: now() - 100 };
    expect(await rejectionReason(await sign({ payload }))).toBe("expired");
  });

  it("签发时间早于 10 分钟（即使 exp 还没到）：expired", async () => {
    const payload = { ...basePayload(), iat: now() - 1000, exp: now() + 100 };
    expect(await rejectionReason(await sign({ payload }))).toBe("expired");
  });

  it("iat 在未来（超出 60 秒偏差）：bad_time", async () => {
    const payload = { ...basePayload(), iat: now() + 600, exp: now() + 900 };
    expect(await rejectionReason(await sign({ payload }))).toBe("bad_time");
  });

  it("寿命超过 10 分钟：too_long_lived", async () => {
    const payload = { ...basePayload(), iat: now(), exp: now() + 3600 };
    expect(await rejectionReason(await sign({ payload }))).toBe("too_long_lived");
  });

  it("缺 exp：bad_claims", async () => {
    const payload = basePayload();
    delete payload["exp"];
    expect(await rejectionReason(await sign({ payload }))).toBe("bad_claims");
  });
});

describe("assertion：签发方、受众、类型", () => {
  it("iss 不对：bad_issuer", async () => {
    const payload = { ...basePayload(), iss: "https://evil.test" };
    expect(await rejectionReason(await sign({ payload }))).toBe("bad_issuer");
  });

  it("aud 不对：bad_audience（别的系统的断言不能拿来访问 Portico）", async () => {
    const payload = { ...basePayload(), aud: "some-other-service" };
    expect(await rejectionReason(await sign({ payload }))).toBe("bad_audience");
  });

  it("typ 不对：bad_type（同一签发方签的普通 JWT 不能冒充调用人断言）", async () => {
    const header = { alg: "ES256", kid: esKey.kid, typ: "JWT" };
    expect(await rejectionReason(await sign({ header }))).toBe("bad_type");
  });

  it("缺 typ：bad_type", async () => {
    const header = { alg: "ES256", kid: esKey.kid };
    expect(await rejectionReason(await sign({ header }))).toBe("bad_type");
  });
});

describe("assertion：密钥与算法", () => {
  it("缺 kid：missing_kid", async () => {
    const header = { alg: "ES256", typ: ASSERTION_TYP };
    expect(await rejectionReason(await sign({ header }))).toBe("missing_kid");
  });

  it("未知 kid：unknown_key", async () => {
    const header = { alg: "ES256", kid: "bot-es-999", typ: ASSERTION_TYP };
    expect(await rejectionReason(await sign({ header }))).toBe("unknown_key");
  });

  it("用同名 kid 的别人私钥签名：bad_signature", async () => {
    expect(await rejectionReason(await sign({ key: impostorKey }))).toBe("bad_signature");
  });

  it("HS256 冒充（用公钥当共享密钥的经典算法混淆）：bad_algorithm", async () => {
    const hmacKey = new TextEncoder().encode(esKey.publicJwk.x ?? "x".repeat(43));
    const token = await new SignJWT(basePayload())
      .setProtectedHeader({ alg: "HS256", kid: esKey.kid, typ: ASSERTION_TYP })
      .sign(hmacKey);
    expect(await rejectionReason(token)).toBe("bad_algorithm");
  });

  it("alg=none：被拒（bad_algorithm 或 malformed_token）", async () => {
    const token = `${base64url({ alg: "none", kid: esKey.kid, typ: ASSERTION_TYP })}.${base64url(basePayload())}.`;
    expect(["bad_algorithm", "malformed_token"]).toContain(await rejectionReason(token));
  });

  it("头部声明 EdDSA 却带 P-256 的 kid：被拒", async () => {
    // 用 Ed25519 私钥签，但 kid 指向 P-256 公钥：jose 按 alg 过滤后找不到匹配的钥匙
    const header = { alg: "EdDSA", kid: esKey.kid, typ: ASSERTION_TYP };
    const reason = await rejectionReason(await sign({ key: edKey, header }));
    expect(["unknown_key", "bad_signature"]).toContain(reason);
  });

  it("随便一串字符：malformed_token", async () => {
    expect(await rejectionReason("not.a.jwt")).toBe("malformed_token");
  });
});

describe("assertion：声明格式", () => {
  it("缺 jti：bad_claims", async () => {
    const payload = basePayload();
    delete payload["jti"];
    expect(await rejectionReason(await sign({ payload }))).toBe("bad_claims");
  });

  it("jti 不是字符串：bad_claims", async () => {
    expect(await rejectionReason(await sign({ payload: { ...basePayload(), jti: 123 } }))).toBe(
      "bad_claims",
    );
  });

  it("缺 sub：bad_claims", async () => {
    const payload = basePayload();
    delete payload["sub"];
    expect(await rejectionReason(await sign({ payload }))).toBe("bad_claims");
  });

  it("sub 含空格：bad_claims", async () => {
    expect(await rejectionReason(await sign({ payload: { ...basePayload(), sub: "U 1001" } }))).toBe(
      "bad_claims",
    );
  });

  it("groups 是逗号串而不是数组：bad_claims", async () => {
    const payload = { ...basePayload(), groups: "portico-sales-south,portico-admin" };
    expect(await rejectionReason(await sign({ payload }))).toBe("bad_claims");
  });

  it("groups 里有空串或零宽字符：bad_claims", async () => {
    for (const groups of [[""], ["portico-sales-south\u200b"]]) {
      expect(await rejectionReason(await sign({ payload: { ...basePayload(), groups } }))).toBe(
        "bad_claims",
      );
    }
  });

  it("src_platform 不在白名单：bad_claims", async () => {
    const payload = { ...basePayload(), src_platform: "feishu" };
    expect(await rejectionReason(await sign({ payload }))).toBe("bad_claims");
  });

  it("缺少 Authorization：missing_token", async () => {
    await expect(authenticator().authenticate({})).rejects.toMatchObject({
      details: { reason: "missing_token" },
    });
  });
});

// ---- 配置 ----

describe("parseAssertionKeys：只收公钥", () => {
  it("含私钥（d）：拒绝，且错误信息里不出现私钥内容", async () => {
    const pair = await generateKeyPair("ES256", { extractable: true });
    const privateJwk = { ...(await exportJWK(pair.privateKey)), kid: "k1" };
    let message = "";
    try {
      parseAssertionKeys(JSON.stringify({ keys: [privateJwk] }));
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("私钥");
    expect(message).not.toContain(String(privateJwk.d));
  });

  it("对称密钥（kty=oct）：拒绝", () => {
    expect(() =>
      parseAssertionKeys(JSON.stringify({ keys: [{ kty: "oct", k: "c2VjcmV0", kid: "k1" }] })),
    ).toThrow(/对称密钥/);
  });

  it("RSA：拒绝", () => {
    expect(() =>
      parseAssertionKeys(JSON.stringify({ keys: [{ kty: "RSA", n: "AQAB", e: "AQAB", kid: "k1" }] })),
    ).toThrow(/kty/);
  });

  it("kid 重复：拒绝", () => {
    expect(() => parseAssertionKeys(JSON.stringify({ keys: [esKey.publicJwk, esKey.publicJwk] }))).toThrow(
      /重复/,
    );
  });

  it("缺 kid：拒绝", () => {
    const noKid: Record<string, unknown> = { ...esKey.publicJwk };
    delete noKid["kid"];
    expect(() => parseAssertionKeys(JSON.stringify({ keys: [noKid] }))).toThrow(/kid/);
  });

  it("alg 与曲线不符：拒绝", () => {
    expect(() =>
      parseAssertionKeys(JSON.stringify({ keys: [{ ...esKey.publicJwk, alg: "EdDSA" }] })),
    ).toThrow(/ES256/);
  });

  it("use 不是 sig：拒绝", () => {
    expect(() =>
      parseAssertionKeys(JSON.stringify({ keys: [{ ...esKey.publicJwk, use: "enc" }] })),
    ).toThrow(/use/);
  });

  it("不是 JWKS 结构：拒绝", () => {
    expect(() => parseAssertionKeys(JSON.stringify([esKey.publicJwk]))).toThrow(ValidationError);
    expect(() => parseAssertionKeys(JSON.stringify({ keys: [] }))).toThrow(/至少/);
    expect(() => parseAssertionKeys(undefined)).toThrow(/PORTICO_ASSERTION_PUBLIC_KEYS/);
  });

  it("超过 10 把：拒绝", () => {
    const many = Array.from({ length: 11 }, (_unused, index) => ({
      ...esKey.publicJwk,
      kid: `k${String(index)}`,
    }));
    expect(() => parseAssertionKeys(JSON.stringify({ keys: many }))).toThrow(/最多/);
  });
});

describe("readAuthConfigFromEnv：assertion 模式", () => {
  function env(extra: Record<string, string> = {}): Record<string, string> {
    return {
      PORTICO_AUTH_MODE: "assertion",
      PORTICO_ASSERTION_ISSUER: ISSUER,
      PORTICO_ASSERTION_AUDIENCE: AUDIENCE,
      PORTICO_ASSERTION_PUBLIC_KEYS: JSON.stringify({ keys: [esKey.publicJwk] }),
      ...extra,
    };
  }

  it("配置齐全：能建出 AssertionAuthenticator", () => {
    const config = readAuthConfigFromEnv(env());
    expect(config.mode).toBe("assertion");
    expect(createAuthenticator(config)).toBeInstanceOf(AssertionAuthenticator);
  });

  it("生产环境允许", () => {
    expect(readAuthConfigFromEnv(env({ PORTICO_ENV: "production" })).mode).toBe("assertion");
  });

  it("缺签发方或受众：拒绝", () => {
    const missingIssuer = env();
    delete missingIssuer["PORTICO_ASSERTION_ISSUER"];
    expect(() => readAuthConfigFromEnv(missingIssuer)).toThrow(/PORTICO_ASSERTION_ISSUER/);
    const missingAudience = env();
    delete missingAudience["PORTICO_ASSERTION_AUDIENCE"];
    expect(() => readAuthConfigFromEnv(missingAudience)).toThrow(/PORTICO_ASSERTION_AUDIENCE/);
  });

  it("签发方含空白：拒绝", () => {
    expect(() => readAuthConfigFromEnv(env({ PORTICO_ASSERTION_ISSUER: "https://bot .test" }))).toThrow(
      /不合规/,
    );
  });

  it("同时配置网关密钥：拒绝混用", () => {
    expect(() =>
      readAuthConfigFromEnv(env({ ["PORTICO_GATEWAY_" + "SECR" + "ET"]: "g".repeat(24) })),
    ).toThrow(/不要同时配置/);
  });
});

// ---- 经真实 HTTP ----

class UnusedGateway implements GatewayPort {
  // 不带停用名单的网关：发现结果与注册中心一致（listCapabilities 走网关，见 R10-03）
  discover(actor: Parameters<GatewayPort["discover"]>[0]): ReturnType<GatewayPort["discover"]> {
    return makeRegistry().discover(actor);
  }

  invoke(): Promise<InvocationResult> {
    return Promise.reject(new Error("本测试不应执行能力"));
  }
}

function app(): PorticoMcpApp {
  return new PorticoMcpApp({
    gateway: new UnusedGateway(),
    registry: makeRegistry(),
    bridge: new IdentityBridge(
      {
        "portico-sales-south": new GroupPolicy({
          permissions: ["erp.order.read"],
          scope: { region: ["south-china"] },
        }),
      },
      { orgId: "org-demo" },
    ),
    authenticator: authenticator(),
  });
}

const running: RunningMcpServer[] = [];

afterEach(async () => {
  while (running.length > 0) {
    await running.pop()?.close();
  }
});

async function start(logs: string[]): Promise<RunningMcpServer> {
  const server = await startMcpServer({
    app: app(),
    config: { gatewaySecret: "", orgId: "org-demo", host: "127.0.0.1", port: 0 },
    logger: (line: string): void => {
      logs.push(line);
    },
  });
  running.push(server);
  return server;
}

function postToolsList(url: string, headers: Record<string, string>): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
}

describe("assertion 模式经真实 HTTP", () => {
  it("有效断言：能列出有权使用的能力", async () => {
    const server = await start([]);
    const client = new Client({ name: "assertion-test", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: bearer(await sign()) },
    });
    await client.connect(transport);
    try {
      const result = await client.callTool({ name: "list_capabilities", arguments: {} });
      const content = (result as { content?: { text?: string }[] }).content;
      const payload = JSON.parse(content?.[0]?.text ?? "{}") as {
        capabilities?: { capability_id?: string }[];
      };
      expect(payload.capabilities?.map((capability) => capability.capability_id)).toContain(
        "erp.order.search",
      );
    } finally {
      await client.close();
    }
  });

  it("没有断言：401 + WWW-Authenticate，日志原因 missing_token", async () => {
    const logs: string[] = [];
    const server = await start(logs);
    const response = await postToolsList(server.url, {});
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe(BEARER_CHALLENGE);
    expect(logs.some((line) => line.includes('"reason":"missing_token"'))).toBe(true);
  });

  it("过期断言：401，日志原因 expired，响应与日志里都没有断言原文", async () => {
    const logs: string[] = [];
    const server = await start(logs);
    const token = await sign({ payload: { ...basePayload(), iat: now() - 700, exp: now() - 100 } });
    const response = await postToolsList(server.url, bearer(token));
    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain(token);
    expect(logs.join("\n")).not.toContain(token);
    expect(logs.some((line) => line.includes('"reason":"expired"'))).toBe(true);
  });
});
