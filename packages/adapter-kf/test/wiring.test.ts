/**
 * 接线：把 kf.hospital.search 接进示例服务（scripts/mcp-server.ts 走的就是这条路），
 * 经真实 MCP（HTTP + SDK 客户端）验证——
 *   - 有 kf.hospital.read 的组看得到 kf_hospital_search，别的组看不到；
 *   - 调用经网关到适配器，委托令牌里的工号是调用人，结果带 data_classification=internal；
 *   - 没有权限的人直接调用也被拒（不是只靠"看不见"）；
 *   - 示例组与额外组重名时启动即报错。
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { decodeJwt } from "jose";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { buildDemoRegistry, createDemoApp } from "@portico/mock-legacy";
import { GroupPolicy, parseDevTokens, startMcpServer } from "@portico/runtime";
import type { RunningMcpServer } from "@portico/runtime";

import {
  DelegationSigner,
  KF_DEMO_GROUP,
  KF_TOOLS,
  KfHospitalSearchAdapter,
  kfExtraFromEnv,
  kfGroupPolicies,
  loadKfContracts,
} from "../src/index.ts";
import type { FetchLike } from "../src/index.ts";
import { es256Pair } from "./keys.ts";

const KF_TOKEN = "dev-token-kf-hospital-0001";
const SALES_TOKEN = "dev-token-sales-south-0002";
const TOKENS = parseDevTokens(
  JSON.stringify({
    [KF_TOKEN]: { sub: "0020500001", groups: [KF_DEMO_GROUP] },
    [SALES_TOKEN]: { sub: "U-1001", groups: ["portico-sales-south"] },
  }),
);
const SCHEME = "Bear" + "er ";

let signer: DelegationSigner;
const running: RunningMcpServer[] = [];
const seen: { url: string; authorization: string; body: string }[] = [];

beforeAll(async () => {
  signer = await DelegationSigner.fromPrivateJwk((await es256Pair()).privateJwk, { audience: "platform_management_api" });
});

afterEach(async () => {
  seen.length = 0;
  while (running.length > 0) {
    await running.pop()?.close();
  }
});

const fakeFetch: FetchLike = (url, init) => {
  seen.push({
    url,
    authorization: new Headers(init.headers).get("authorization") ?? "",
    body: typeof init.body === "string" ? init.body : "",
  });
  return Promise.resolve(
    new Response(
      JSON.stringify({
        ok: true,
        data: { rows: [{ code: "H0001", name: "广州市第一人民医院", province_name: "广东省", Telephone: "020-1" }], total: 1 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    ),
  );
};

async function serve(): Promise<string> {
  const adapter = new KfHospitalSearchAdapter({ baseUrl: "http://127.0.0.1:3000", signer, fetch: fakeFetch });
  const app = createDemoApp({
    auth: { mode: "dev-token", tokens: TOKENS },
    extra: { contracts: loadKfContracts(), adapters: [adapter], tools: KF_TOOLS, groups: kfGroupPolicies() },
  });
  const server = await startMcpServer({
    app,
    config: { gatewaySecret: "", orgId: "org-demo", host: "127.0.0.1", port: 0 },
  });
  running.push(server);
  return server.url;
}

async function withClient<T>(url: string, token: string, run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ name: "adapter-kf-wiring-test", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { authorization: SCHEME + token } },
  });
  await client.connect(transport);
  try {
    return await run(client);
  } finally {
    await client.close();
  }
}

function payloadOf(result: unknown): Record<string, unknown> {
  const content = (result as { content?: { text?: string }[] }).content;
  return JSON.parse(content?.[0]?.text ?? "{}") as Record<string, unknown>;
}

describe("接进示例服务", () => {
  it("有 kf.hospital.read 的组看得到 kf_hospital_search，销售组看不到", async () => {
    const url = await serve();
    const kfTools = await withClient(url, KF_TOKEN, async (client) => (await client.listTools()).tools.map((tool) => tool.name));
    expect(kfTools.sort()).toEqual(["kf_hospital_search", "list_capabilities"]);
    const salesTools = await withClient(url, SALES_TOKEN, async (client) =>
      (await client.listTools()).tools.map((tool) => tool.name),
    );
    expect(salesTools).not.toContain("kf_hospital_search");
    expect(salesTools).toContain("erp_order_search");
  });

  it("调用经网关到适配器：令牌里是调用人的工号，结果是映射后的字段并带 internal", async () => {
    const url = await serve();
    const payload = await withClient(url, KF_TOKEN, async (client) =>
      payloadOf(await client.callTool({ name: "kf_hospital_search", arguments: { name: "人民", limit: 5 } })),
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("http://127.0.0.1:3000/portico/v1/kf.hospital.search");
    expect(JSON.parse(seen[0]?.body ?? "{}")).toEqual({ name: "人民", limit: 5 });
    const claims = decodeJwt((seen[0]?.authorization ?? "").slice(SCHEME.length));
    expect(claims.sub).toBe("0020500001");
    expect(claims["cap"]).toBe("kf.hospital.search");
    expect(payload["data_classification"]).toBe("internal");
    expect(JSON.stringify(payload)).toContain("广州市第一人民医院");
    expect(JSON.stringify(payload)).not.toContain("020-1");
  });

  it("没有权限的人直接调用也被拒，请求不会发到客服平台", async () => {
    const url = await serve();
    const payload = await withClient(url, SALES_TOKEN, async (client) =>
      payloadOf(await client.callTool({ name: "kf_hospital_search", arguments: {} })),
    );
    expect(JSON.stringify(payload)).toContain("FORBIDDEN");
    expect(seen).toHaveLength(0);
  });

  it("模型多塞参数（例如别人的工号）：入参校验拒绝，请求不会发出", async () => {
    const url = await serve();
    const payload = await withClient(url, KF_TOKEN, async (client) =>
      payloadOf(await client.callTool({ name: "kf_hospital_search", arguments: { sub: "0000000001" } })),
    );
    expect(JSON.stringify(payload)).toContain("VALIDATION_ERROR");
    expect(seen).toHaveLength(0);
  });

  it("不传 extra 时与以前完全一样：没有 kf 工具", () => {
    const app = createDemoApp({ auth: { mode: "dev-token", tokens: TOKENS } });
    expect(app.listTools().map((tool) => tool.name)).not.toContain("kf_hospital_search");
    expect(buildDemoRegistry().latest("kf.hospital.search")).toBeNull();
    expect(buildDemoRegistry(loadKfContracts()).latest("kf.hospital.search")?.status).toBe("published");
  });

  it("额外组与示例组重名：启动即报错", () => {
    expect(() =>
      createDemoApp({
        auth: { mode: "dev-token", tokens: TOKENS },
        extra: {
          contracts: [],
          adapters: [],
          tools: [],
          groups: { "portico-sales-south": new GroupPolicy({ permissions: ["kf.hospital.read"] }) },
        },
      }),
    ).toThrow(/重名/);
  });
});

describe("kfExtraFromEnv", () => {
  it("没配地址时为 null；配全时给出契约、适配器、工具、组与地址", async () => {
    expect(await kfExtraFromEnv({})).toBeNull();
    const extra = await kfExtraFromEnv({
      PORTICO_KF_BASE_URL: "https://kf.example.com/",
      PORTICO_DELEGATION_SIGNING_KEY: JSON.stringify((await es256Pair()).privateJwk),
    });
    expect(extra?.endpoint).toBe("https://kf.example.com/portico/v1/kf.hospital.search");
    expect(extra?.contracts.map((contract) => contract.capabilityId)).toEqual(["kf.hospital.search"]);
    expect(extra?.tools.map((tool) => tool.toolName)).toEqual(["kf_hospital_search"]);
    expect(Object.keys(extra?.groups ?? {})).toEqual([KF_DEMO_GROUP]);
  });
});
