/**
 * 认证接口与 dev-token 模式（认证设计 §3 / §5）。
 *
 * 覆盖三层：
 *   1. 令牌表的解析与校验（启动期就该拒的东西）；
 *   2. DevTokenAuthenticator 的 precheck / authenticate；
 *   3. 经真实 HTTP 的整条链路：401 + WWW-Authenticate、令牌决定身份、
 *      x-obot-* 头在 dev-token 模式下不起作用、重复的 Authorization 被拒。
 */
import { connect } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import {
  BEARER_CHALLENGE,
  DevTokenAuthenticator,
  GroupPolicy,
  IdentityBridge,
  ObotAuthenticator,
  PorticoMcpApp,
  Unauthorized,
  ValidationError,
  createAuthenticator,
  parseDevTokens,
  readAuthConfigFromEnv,
  readConfigFromEnv,
  startMcpServer,
  type GatewayPort,
  type InvocationResult,
  type RunningMcpServer,
} from "../src/index.ts";
import { makeRegistry } from "./fixtures.ts";

const SOUTH_TOKEN = "dev-token-south-000001";
const NORTH_TOKEN = "dev-token-north-000002";

const TABLE = {
  [SOUTH_TOKEN]: { sub: "U-1001", name: "华南销售", groups: ["portico-sales-south"] },
  [NORTH_TOKEN]: { sub: "U-1002", groups: ["portico-sales-north"] },
};

const TABLE_JSON = JSON.stringify(TABLE);

function bridge(): IdentityBridge {
  return new IdentityBridge(
    {
      "portico-sales-south": new GroupPolicy({
        permissions: ["erp.order.read"],
        scope: { region: ["south-china"] },
      }),
      "portico-sales-north": new GroupPolicy({
        permissions: ["erp.order.read"],
        scope: { region: ["north-china"] },
      }),
    },
    { orgId: "org-demo" },
  );
}

/** 这些测试只看身份，不执行能力：网关被调用就是 bug。 */
class UnusedGateway implements GatewayPort {
  // 不带停用名单的网关：发现结果与注册中心一致（listCapabilities 走网关，见 R10-03）
  discover(actor: Parameters<GatewayPort["discover"]>[0]): ReturnType<GatewayPort["discover"]> {
    return makeRegistry().discover(actor);
  }

  invoke(): Promise<InvocationResult> {
    return Promise.reject(new Error("本测试不应执行能力"));
  }
}

function devApp(): PorticoMcpApp {
  return new PorticoMcpApp({
    gateway: new UnusedGateway(),
    registry: makeRegistry(),
    bridge: bridge(),
    authenticator: new DevTokenAuthenticator(TABLE),
  });
}

function headers(value: string): Record<string, string> {
  return { authorization: value };
}

// ---- 1. 令牌表 ----

describe("parseDevTokens / 令牌表校验", () => {
  it("缺少 PORTICO_DEV_TOKENS 时拒绝", () => {
    expect(() => parseDevTokens(undefined)).toThrow(ValidationError);
    expect(() => parseDevTokens("   ")).toThrow(/PORTICO_DEV_TOKENS/);
  });

  it("不是 JSON 时拒绝，且不回显原文", () => {
    const text = `{"${SOUTH_TOKEN}": oops}`;
    let message = "";
    try {
      parseDevTokens(text);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("不是合法的 JSON");
    expect(message).not.toContain(SOUTH_TOKEN);
  });

  it("数组或非对象拒绝", () => {
    expect(() => parseDevTokens("[]")).toThrow(ValidationError);
    expect(() => parseDevTokens('"x"')).toThrow(ValidationError);
  });

  it("空表拒绝", () => {
    expect(() => new DevTokenAuthenticator({})).toThrow(/为空/);
  });

  it("过短的令牌拒绝，错误信息只说第几条，不含令牌", () => {
    let message = "";
    try {
      new DevTokenAuthenticator({ short: { sub: "U-1" } });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("第 1 个令牌");
    expect(message).not.toContain("short");
  });

  it("令牌含空白拒绝", () => {
    expect(() => new DevTokenAuthenticator({ "dev token with space 1": { sub: "U-1" } })).toThrow(
      ValidationError,
    );
  });

  it("sub 不合规拒绝（空串、含空格、超长）", () => {
    for (const sub of ["", "U 1001", "x".repeat(129), 1001]) {
      expect(() => new DevTokenAuthenticator({ [SOUTH_TOKEN]: { sub } })).toThrow(/sub/);
    }
  });

  it("未知字段拒绝：把 groups 写成 group 不能悄悄变成没有组", () => {
    expect(
      () => new DevTokenAuthenticator({ [SOUTH_TOKEN]: { sub: "U-1001", group: ["a"] } }),
    ).toThrow(/未知字段/);
  });

  it("groups 必须是合规组名数组", () => {
    for (const groups of ["portico-sales-south", [1], [""], [" a"], ["a\u200b"]]) {
      expect(() => new DevTokenAuthenticator({ [SOUTH_TOKEN]: { sub: "U-1001", groups } })).toThrow(
        /groups/,
      );
    }
  });

  it("合规的表能解析", () => {
    expect(() => new DevTokenAuthenticator(parseDevTokens(TABLE_JSON))).not.toThrow();
  });
});

// ---- 2. DevTokenAuthenticator ----

describe("DevTokenAuthenticator", () => {
  const auth = new DevTokenAuthenticator(TABLE);

  it("令牌决定身份：sub、显示名、组", async () => {
    const caller = await auth.authenticate(headers(`Bearer ${SOUTH_TOKEN}`));
    expect(caller.subjectId).toBe("U-1001");
    expect(caller.displayName).toBe("华南销售");
    expect([...caller.groups]).toEqual(["portico-sales-south"]);
  });

  it("没有 name 时显示名用 sub", async () => {
    const caller = await auth.authenticate(headers(`Bearer ${NORTH_TOKEN}`));
    expect(caller.displayName).toBe("U-1002");
  });

  it("scheme 大小写不敏感", async () => {
    const caller = await auth.authenticate(headers(`bearer ${SOUTH_TOKEN}`));
    expect(caller.subjectId).toBe("U-1001");
  });

  it("缺少 Authorization：Unauthorized，原因 missing_token", async () => {
    await expect(auth.authenticate({})).rejects.toMatchObject({
      details: { reason: "missing_token" },
    });
  });

  it("错误的令牌：Unauthorized，原因 bad_token，错误里不含令牌", async () => {
    const wrong = "dev-token-wrong-0000003";
    const error: unknown = await auth.authenticate(headers(`Bearer ${wrong}`)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Unauthorized);
    expect((error as Unauthorized).details).toEqual({ reason: "bad_token" });
    expect((error as Unauthorized).message).not.toContain(wrong);
  });

  it("不是 Bearer：Unauthorized，原因 bad_scheme", async () => {
    await expect(auth.authenticate(headers(`Basic ${SOUTH_TOKEN}`))).rejects.toMatchObject({
      details: { reason: "bad_scheme" },
    });
    // 令牌后面多了东西也不行，不做"截一段再试"
    await expect(auth.authenticate(headers(`Bearer ${SOUTH_TOKEN} extra`))).rejects.toBeInstanceOf(
      Unauthorized,
    );
  });

  it("令牌的前缀或后缀都不算命中", async () => {
    await expect(auth.authenticate(headers(`Bearer ${SOUTH_TOKEN.slice(0, -1)}`))).rejects.toBeInstanceOf(
      Unauthorized,
    );
    await expect(auth.authenticate(headers(`Bearer ${SOUTH_TOKEN}x`))).rejects.toBeInstanceOf(
      Unauthorized,
    );
  });

  it("x-obot-* 头在 dev-token 模式下不起作用", async () => {
    const caller = await auth.authenticate({
      authorization: `Bearer ${SOUTH_TOKEN}`,
      "x-obot-user-id": "U-9999",
      "x-obot-idp-groups": "portico-admin",
    });
    expect(caller.subjectId).toBe("U-1001");
    expect([...caller.groups]).toEqual(["portico-sales-south"]);
  });

  it("precheck：失败时带 Bearer challenge，成功时 ok", async () => {
    const missing = await auth.precheck(() => "");
    expect(missing).toEqual({
      ok: false,
      reason: "missing_token",
      message: "未认证：缺少或无效的访问令牌",
      challenge: BEARER_CHALLENGE,
    });
    const passed = await auth.precheck((name) =>
      name === "authorization" ? `Bearer ${SOUTH_TOKEN}` : "",
    );
    expect(passed).toEqual({ ok: true });
  });

  it("只对 authorization 做重复检测", () => {
    expect(auth.watchedHeaders).toEqual(["authorization"]);
  });
});

// ---- 3. 模式选择 ----

describe("readAuthConfigFromEnv", () => {
  it("两样都没配：拒绝，并提示两种做法", () => {
    let message = "";
    try {
      readAuthConfigFromEnv({});
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("PORTICO_GATEWAY_SECRET");
    expect(message).toContain("PORTICO_AUTH_MODE");
  });

  it("没设模式但有网关密钥：按 obot 处理（兼容现有部署）", () => {
    const secret = "a-gateway-secret-0001";
    expect(readAuthConfigFromEnv({ PORTICO_GATEWAY_SECRET: secret })).toEqual({
      mode: "obot",
      gatewaySecret: secret,
    });
  });

  it("obot 模式缺密钥拒绝；密钥过短拒绝", () => {
    expect(() => readAuthConfigFromEnv({ PORTICO_AUTH_MODE: "obot" })).toThrow(/PORTICO_GATEWAY_SECRET/);
    expect(() =>
      readAuthConfigFromEnv({ PORTICO_AUTH_MODE: "obot", PORTICO_GATEWAY_SECRET: "short" }),
    ).toThrow(/太短/);
  });

  it("dev-token 模式能读出令牌表", () => {
    const config = readAuthConfigFromEnv({
      PORTICO_AUTH_MODE: "dev-token",
      PORTICO_DEV_TOKENS: TABLE_JSON,
    });
    expect(config.mode).toBe("dev-token");
    expect(createAuthenticator(config)).toBeInstanceOf(DevTokenAuthenticator);
  });

  it("dev-token 模式在生产环境拒绝启动", () => {
    expect(() =>
      readAuthConfigFromEnv({
        PORTICO_AUTH_MODE: "dev-token",
        PORTICO_DEV_TOKENS: TABLE_JSON,
        PORTICO_ENV: "production",
      }),
    ).toThrow(/production/);
  });

  it("dev-token 模式同时配了网关密钥：拒绝混用", () => {
    expect(() =>
      readAuthConfigFromEnv({
        PORTICO_AUTH_MODE: "dev-token",
        PORTICO_DEV_TOKENS: TABLE_JSON,
        PORTICO_GATEWAY_SECRET: "a-gateway-secret-0001",
      }),
    ).toThrow(/不要同时配置/);
  });

  it("令牌表结构错误在读配置时就暴露", () => {
    expect(() =>
      readAuthConfigFromEnv({
        PORTICO_AUTH_MODE: "dev-token",
        PORTICO_DEV_TOKENS: JSON.stringify({ [SOUTH_TOKEN]: { sub: "" } }),
      }),
    ).toThrow(/sub/);
  });

  it("未知模式拒绝", () => {
    expect(() => readAuthConfigFromEnv({ PORTICO_AUTH_MODE: "none" })).toThrow(/不支持/);
  });

  it("readConfigFromEnv：dev-token 模式下 gatewaySecret 为空串，auth 带模式", () => {
    const config = readConfigFromEnv({
      PORTICO_AUTH_MODE: "dev-token",
      PORTICO_DEV_TOKENS: TABLE_JSON,
    });
    expect(config.gatewaySecret).toBe("");
    expect(config.auth?.mode).toBe("dev-token");
  });
});

// ---- 4. PorticoMcpApp ----

describe("PorticoMcpApp 的认证组装", () => {
  it("gatewaySecret 与 authenticator 同时给：拒绝", () => {
    expect(
      () =>
        new PorticoMcpApp({
          gateway: new UnusedGateway(),
          registry: makeRegistry(),
          bridge: bridge(),
          gatewaySecret: "a-gateway-secret-0001",
          authenticator: new DevTokenAuthenticator(TABLE),
        }),
    ).toThrow(/二选一/);
  });

  it("只给 gatewaySecret：仍是 obot 模式（兼容）", () => {
    const app = new PorticoMcpApp({
      gateway: new UnusedGateway(),
      registry: makeRegistry(),
      bridge: bridge(),
      gatewaySecret: "a-gateway-secret-0001",
    });
    expect(app.authenticator).toBeInstanceOf(ObotAuthenticator);
  });

  it("dev-token 模式下 actorFromHeaders 明确拒绝，不悄悄退回 obot 解析", () => {
    expect(() =>
      devApp().actorFromHeaders({ "x-obot-user-id": "U-1001", "x-portico-gateway-secret": "x" }),
    ).toThrow(/只用于 obot 模式/);
  });

  it("authenticate：令牌 → 组 → 权限与数据范围", async () => {
    const actor = await devApp().authenticate(headers(`Bearer ${SOUTH_TOKEN}`));
    expect(actor.subjectId).toBe("U-1001");
    expect(actor.permissions.has("erp.order.read")).toBe(true);
    expect([...(actor.scope["region"] ?? [])]).toEqual(["south-china"]);
  });
});

// ---- 5. 经真实 HTTP ----

const running: RunningMcpServer[] = [];

afterEach(async () => {
  while (running.length > 0) {
    await running.pop()?.close();
  }
});

async function startDev(logs: string[] = []): Promise<RunningMcpServer> {
  const server = await startMcpServer({
    app: devApp(),
    config: { gatewaySecret: "", orgId: "org-demo", host: "127.0.0.1", port: 0 },
    logger: (line: string): void => {
      logs.push(line);
    },
  });
  running.push(server);
  return server;
}

async function listCapabilitiesAs(url: string, extraHeaders: Record<string, string>): Promise<unknown> {
  const client = new Client({ name: "dev-token-test", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: extraHeaders },
  });
  await client.connect(transport);
  try {
    const result = await client.callTool({ name: "list_capabilities", arguments: {} });
    const content = (result as { content?: { text?: string }[] }).content;
    return JSON.parse(content?.[0]?.text ?? "{}") as unknown;
  } finally {
    await client.close();
  }
}

/** 发一个原始 HTTP 请求，返回状态行与头部（用来构造 fetch 发不出的重复头）。 */
function rawRequest(port: number, lines: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => {
      // lines 里已经含有头与正文之间的空行，这里不再追加，避免正文后面多出字节
      socket.write(lines.join("\r\n"));
    });
    let received = "";
    socket.on("data", (chunk: Buffer) => {
      received += chunk.toString("utf8");
    });
    socket.on("end", () => {
      resolve(received);
    });
    socket.on("error", reject);
    socket.setTimeout(5_000, () => {
      socket.destroy();
      resolve(received);
    });
  });
}

describe("dev-token 模式经真实 HTTP", () => {
  it("不带令牌：401，带 WWW-Authenticate，日志原因 missing_token", async () => {
    const logs: string[] = [];
    const server = await startDev(logs);
    const response = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe(BEARER_CHALLENGE);
    expect(logs.some((line) => line.includes('"reason":"missing_token"'))).toBe(true);
  });

  it("错误的令牌：401，响应与日志里都不含令牌", async () => {
    const logs: string[] = [];
    const server = await startDev(logs);
    const wrong = "dev-token-wrong-0000003";
    const response = await fetch(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${wrong}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain(wrong);
    expect(logs.join("\n")).not.toContain(wrong);
    expect(logs.some((line) => line.includes('"reason":"bad_token"'))).toBe(true);
  });

  it("令牌决定看到的能力；伪造的 x-obot-* 头不起作用", async () => {
    const server = await startDev();

    const south = (await listCapabilitiesAs(server.url, {
      authorization: `Bearer ${SOUTH_TOKEN}`,
    })) as { capabilities?: { capability_id?: string }[] };
    expect(south.capabilities?.map((capability) => capability.capability_id)).toContain("erp.order.search");

    // 带着华南的令牌，再伪造一个别人的 Obot 身份：身份仍然只来自令牌
    const forged = (await listCapabilitiesAs(server.url, {
      authorization: `Bearer ${SOUTH_TOKEN}`,
      "x-obot-user-id": "U-9999",
      "x-obot-idp-groups": "portico-admin",
    })) as { capabilities?: { capability_id?: string }[] };
    expect(forged).toEqual(south);
  });

  it("重复的 Authorization 头：400", async () => {
    const server = await startDev();
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const response = await rawRequest(server.port, [
      "POST /mcp HTTP/1.1",
      "Host: 127.0.0.1",
      "Content-Type: application/json",
      "Accept: application/json, text/event-stream",
      `Authorization: Bearer ${SOUTH_TOKEN}`,
      `Authorization: Bearer ${NORTH_TOKEN}`,
      `Content-Length: ${String(Buffer.byteLength(body))}`,
      "Connection: close",
      "",
      body,
    ]);
    expect(response.startsWith("HTTP/1.1 400")).toBe(true);
    expect(response).toContain("authorization");
  });
});
