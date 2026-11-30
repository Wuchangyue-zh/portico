/**
 * MCP 的 HTTP 层。
 *
 * 这一层测的是"SDK 的 handler 看不到的那部分"：重复头与 `__proto__` 键。
 * 前者在 Node 里已经被合并成 ", "，后者在 zod 解析时被静默丢掉——
 * 两件事都必须在请求进入协议处理之前拦下。
 *
 * 用真实 HTTP 服务器 + 真实 fetch，不用 mock：这两条防线的价值就在于
 * 它守的是真实传输层的形变。
 */
import { connect } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import {
  MAX_BODY_BYTES,
  PorticoMcpApp,
  type AuditSink,
  findDuplicateHeaders,
  parseJsonStrict,
  startMcpServer,
  type RunningMcpServer,
} from "@portico/runtime";

import { createDemoApp } from "../src/mcp-demo.ts";

const SECRET = "http-test-secret-1234567";

const running: RunningMcpServer[] = [];

/** 收集日志行，用来断言"日志里没有密钥和头值"。 */
type LogSink = string[];

async function serve(logs?: LogSink): Promise<RunningMcpServer> {
  const app = createDemoApp({ gatewaySecret: SECRET, orgId: "org-demo" });
  const server = await startMcpServer({
    app,
    config: { gatewaySecret: SECRET, orgId: "org-demo", host: "127.0.0.1", port: 0 },
    ...(logs === undefined
      ? {}
      : {
          logger: (line: string): void => {
            logs.push(line);
          },
        }),
  });
  running.push(server);
  return server;
}

afterEach(async () => {
  while (running.length > 0) {
    const server = running.pop();
    await server?.close();
  }
});

function attribution(user = "U-1001", groups = "portico-sales-south"): Record<string, string> {
  return {
    "x-portico-gateway-secret": SECRET,
    "x-obot-user-id": user,
    "x-obot-user-name": user,
    "x-obot-idp-groups": groups,
  };
}

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "http-test", version: "0.0.0" },
  },
};

async function post(
  url: string,
  body: string,
  headers: Record<string, string>,
): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body,
  });
}

describe("findDuplicateHeaders", () => {
  it("找出重复的受关注头，大小写不敏感", () => {
    const rawHeaders = [
      "X-Obot-User-Id",
      "U-1001",
      "x-obot-user-id",
      "U-1002",
      "content-type",
      "application/json",
      "content-type",
      "text/plain",
    ];

    // content-type 重复不管，只看信任判定用到的头
    expect(findDuplicateHeaders(rawHeaders)).toEqual(["x-obot-user-id"]);
  });

  it("没有重复时返回空数组", () => {
    expect(findDuplicateHeaders(["x-obot-user-id", "U-1001"])).toEqual([]);
  });

  it("多个受关注头都重复时一并列出（排序后）", () => {
    const rawHeaders = [
      "x-obot-idp-groups",
      "a",
      "x-obot-idp-groups",
      "b",
      "x-portico-gateway-secret",
      "s",
      "x-portico-gateway-secret",
      "s",
    ];

    expect(findDuplicateHeaders(rawHeaders)).toEqual([
      "x-obot-idp-groups",
      "x-portico-gateway-secret",
    ]);
  });
});

describe("parseJsonStrict", () => {
  it("拒绝任意层级的 __proto__ 键", () => {
    expect(() => parseJsonStrict('{"a":{"__proto__":{"x":1}}}')).toThrow(SyntaxError);
    expect(() => parseJsonStrict('{"__proto__":{"x":1}}')).toThrow(SyntaxError);
  });

  it("接受正常的 JSON", () => {
    expect(parseJsonStrict('{"a":1,"b":[2]}')).toEqual({ a: 1, b: [2] });
  });

  it("__proto__ 作为字符串值不受影响", () => {
    expect(parseJsonStrict('{"a":"__proto__"}')).toEqual({ a: "__proto__" });
  });
});

describe("HTTP 层的拒绝", () => {
  it("重复的归属头被拒（400）—— 用原始 socket 发，因为 fetch 会合并同名头", async () => {
    const server = await serve();
    const response = await sendRawRequest(server, [
      "X-Obot-User-Id: U-1001",
      "x-obot-user-id: U-1002",
      `x-portico-gateway-secret: ${SECRET}`,
      `x-obot-idp-groups: portico-sales-south`,
    ]);

    expect(response).toContain("400");
    expect(response).toContain("重复的请求头");
    expect(response).toContain("x-obot-user-id");
  });

  it("没有重复头时原始请求能正常进入协议层", async () => {
    const server = await serve();
    const body = JSON.stringify(INITIALIZE);
    const response = await sendRawRequest(
      server,
      [
        `x-portico-gateway-secret: ${SECRET}`,
        "x-obot-user-id: U-1001",
        "x-obot-idp-groups: portico-sales-south",
      ],
      body,
    );

    expect(response).toContain("200");
  });

  it("请求体含 __proto__ 键时返回 400", async () => {
    const server = await serve();
    const body = JSON.stringify(INITIALIZE).replace(
      '"capabilities":{}',
      '"capabilities":{"__proto__":{"x":1}}',
    );

    const response = await post(server.url, body, attribution());

    expect(response.status).toBe(400);
    const payload = (await response.json()) as { error: { message: string } };
    expect(payload.error.message).toContain("__proto__");
  });

  it("请求体超过上限时返回 400", async () => {
    const server = await serve();
    const huge = `{"jsonrpc":"2.0","id":1,"method":"ping","params":{"pad":"${"x".repeat(MAX_BODY_BYTES)}"}}`;

    const response = await post(server.url, huge, attribution());

    expect(response.status).toBe(400);
  });

  it("路径不对返回 404", async () => {
    const server = await serve();
    const response = await fetch(server.url.replace("/mcp", "/nope"), { method: "POST" });

    expect(response.status).toBe(404);
  });

  // ---- B5-1：畸形请求目标与兜底 ----

  it("B5-1 畸形请求目标（GET //[）返回 400，且进程不死", async () => {
    // 复现：new URL("//[", "http://localhost") 抛 ERR_INVALID_URL。原实现在 async
    // handler 里抛，被 void 丢掉 → unhandledRejection → Node 默认退出整个进程。
    // 一条未认证的请求就能让服务下线。
    //
    // 断言必须是"我们自己的 400"：llhttp 在协议层拒绝畸形请求时，Node 默认的
    // clientError 也会回 "HTTP/1.1 400 Bad Request"。只查状态码区分不了两者。
    const logs: LogSink = [];
    const server = await serve(logs);
    const response = await sendRawRequest(
      server,
      [
        `x-portico-gateway-secret: ${SECRET}`,
        "x-obot-user-id: U-1001",
        "x-obot-idp-groups: portico-sales-south",
      ],
      undefined,
      "GET //[ HTTP/1.1",
    );

    expect(response).toContain("400");
    // 证据一：JSON-RPC 错误体的文案与自定义码来自我们自己的分支
    expect(response).toContain("请求目标无法解析");
    expect(response).toContain("-32600");
    // 证据二：结构化日志记录了对应的 reason
    const reasons = logs
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((event) => event["event"] === "mcp.拒绝")
      .map((event) => event["reason"]);
    expect(reasons).toContain("invalid_request_target");
  });

  it("B5-1 畸形请求之后服务仍能正常响应 initialize", async () => {
    const server = await serve();
    await sendRawRequest(
      server,
      [`x-portico-gateway-secret: ${SECRET}`],
      undefined,
      "GET //[ HTTP/1.1",
    );

    // 服务没死：真实客户端还能完成握手
    const client = new Client({ name: "after-b51", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: attribution() },
    });
    await client.connect(transport);
    try {
      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name)).toContain("erp_order_search");
    } finally {
      await client.close();
    }
  });
});

describe("D-33 所有 /mcp 请求都要先过网关密钥", () => {
  // 之前 initialize、tools/list 与 GET SSE 都不校验密钥：未认证方可以拿到全部工具的
  // schema（含字段说明），也能开长连接占资源。Python/FastMCP 同样如此，属等价缺口，
  // 但按"更严"的方向修掉。

  it("没有密钥时 initialize 被拒（401）", async () => {
    const server = await serve();
    const response = await post(server.url, JSON.stringify(INITIALIZE), {
      "x-obot-user-id": "U-1001",
      "x-obot-idp-groups": "portico-sales-south",
    });

    expect(response.status).toBe(401);
  });

  it("没有密钥时 tools/list 与 GET（SSE）也拿不到任何东西", async () => {
    const server = await serve();
    const listBody = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });

    expect((await post(server.url, listBody, {})).status).toBe(401);
    expect((await fetch(server.url, { method: "GET" })).status).toBe(401);
    expect((await fetch(server.url, { method: "DELETE" })).status).toBe(401);
  });

  it("密钥错误时同样 401，且不泄露任何工具信息", async () => {
    const server = await serve();
    const response = await post(server.url, JSON.stringify(INITIALIZE), {
      "x-portico-gateway-secret": "wrong-secret-value-1234",
      "x-obot-user-id": "U-1001",
    });

    expect(response.status).toBe(401);
    const text = await response.text();
    expect(text).not.toContain("erp_order_search");
  });

  it("带正确密钥时 initialize 正常", async () => {
    const server = await serve();
    const response = await post(server.url, JSON.stringify(INITIALIZE), attribution());

    expect(response.status).toBe(200);
  });

  it("密钥校验发生在重复头检测之前，重复头不会泄露给未认证方", async () => {
    // 没有密钥 + 重复头：先答 401，不告诉对方"头重复了"这种细节
    const server = await serve();
    const response = await sendRawRequest(server, [
      "X-Obot-User-Id: U-1001",
      "x-obot-user-id: U-1002",
    ]);

    expect(response).toContain("401");
    expect(response).not.toContain("重复的请求头");
  });
});

describe("⑪ 结构化日志", () => {
  it("拒绝请求会写一行 JSON，字段为 event/reason/trace/path", async () => {
    const logs: LogSink = [];
    const server = await serve(logs);

    await post(server.url, JSON.stringify(INITIALIZE), {});

    const line = logs.at(-1);
    expect(line).toBeDefined();
    const parsed = JSON.parse(line ?? "{}") as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual(["event", "path", "reason", "trace"]);
    expect(parsed["path"]).toBe("/mcp");
    expect(typeof parsed["reason"]).toBe("string");
    expect(typeof parsed["event"]).toBe("string");
  });

  it("日志里不含密钥、头值与请求体", async () => {
    const logs: LogSink = [];
    const server = await serve(logs);

    // 一条会被拒的请求：把密钥配错，并带上可辨识的头值与请求体片段
    await post(server.url, JSON.stringify(INITIALIZE), {
      "x-portico-gateway-secret": "do-not-log-this-secret",
      "x-obot-user-id": "U-9001-SHOULD-NOT-APPEAR",
      "x-obot-idp-groups": "group-should-not-appear",
    });
    // 再发一条正常请求，确认成功路径的日志同样干净
    await post(server.url, JSON.stringify(INITIALIZE), attribution("U-1001", "portico-sales-south"));

    const all = logs.join("\n");
    expect(all).not.toContain(SECRET);
    expect(all).not.toContain("do-not-log-this-secret");
    expect(all).not.toContain("U-9001-SHOULD-NOT-APPEAR");
    expect(all).not.toContain("group-should-not-appear");
    expect(all).not.toContain("initialize");
    // 每行都是合法 JSON
    for (const line of logs) {
      expect(() => {
        JSON.parse(line) as unknown;
      }).not.toThrow();
    }
  });
});

/** 装一个记录"网关收到的参数"的间谍服务：用来证明参数没有被中途改写。 */
function makeSpyServer(seen: Record<string, unknown>[]): {
  start: () => Promise<RunningMcpServer>;
} {
  return {
    start: async (): Promise<RunningMcpServer> => {
      const demo = createDemoApp({ gatewaySecret: SECRET, orgId: "org-demo" });
      const app = new PorticoMcpApp({
        gateway: {
          discover: (actor): ReturnType<typeof demo.gateway.discover> =>
            demo.gateway.discover(actor),
          invoke: (actor, capabilityId, params, options) => {
            seen.push({ ...params });
            return demo.gateway.invoke(actor, capabilityId, params, options);
          },
        },
        registry: demo.registry,
        bridge: demo.bridge,
        gatewaySecret: SECRET,
      });
      const server = await startMcpServer({
        app,
        config: { gatewaySecret: SECRET, orgId: "org-demo", host: "127.0.0.1", port: 0 },
      });
      running.push(server);
      return server;
    },
  };
}

describe("D-21 经真实 MCP 客户端 + HTTP：参数原样到达网关", () => {
  it("page_size 写成字符串时不转换，交给 Ajv 拒绝", async () => {
    const server = await serve();
    const client = new Client({ name: "d21-http", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: attribution() },
    });
    await client.connect(transport);

    try {
      const call = await client.callTool({
        name: "erp_order_search",
        arguments: { start_date: "2026-11-01", end_date: "2026-11-22", page_size: "30" },
      });
      const payload = JSON.parse(textOf(call)) as {
        status: string;
        error: { code: string; message: string };
      };

      expect(payload.status).toBe("failed");
      expect(payload.error.code).toBe("VALIDATION_ERROR");
      // 报错指到 page_size，说明字符串没有被悄悄转成整数
      expect(payload.error.message).toContain("page_size");
    } finally {
      await client.close();
    }
  });

  it("多余的键经 HTTP 到达网关时仍在（没有被剥掉）", async () => {
    // 只看 Ajv 的报错不够：它在 message 里不点名是哪个键。这里用间谍网关记录
    // 真正到达 invoke 的参数，既证明"没被剥键"，也证明"确实被 additionalProperties 拒绝"。
    const seen: Record<string, unknown>[] = [];
    const spy = makeSpyServer(seen);
    const server = await spy.start();

    const client = new Client({ name: "d21-http", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: attribution() },
    });
    await client.connect(transport);

    try {
      const call = await client.callTool({
        name: "erp_order_search",
        arguments: { start_date: "2026-11-01", end_date: "2026-11-22", extra: 1 },
      });
      const payload = JSON.parse(textOf(call)) as {
        status: string;
        error: { code: string; message: string };
      };

      expect(payload.status).toBe("failed");
      expect(payload.error.code).toBe("VALIDATION_ERROR");
      expect(payload.error.message).toContain("additional properties");
    } finally {
      await client.close();
    }

    // 关键断言：extra 活着到了网关，没有被 MCP 层或 HTTP 层剥掉
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual({ start_date: "2026-11-01", end_date: "2026-11-22", extra: 1 });
  });

  it("非法日期经 HTTP 不被 format 拦下，真的到达适配器", async () => {
    // D-01：迁移期不校验 format。若这一层做了 format 校验，请求会在 schema 阶段被拒。
    const server = await serve();
    const client = new Client({ name: "d21-http", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: attribution() },
    });
    await client.connect(transport);

    try {
      const call = await client.callTool({
        name: "erp_order_search",
        arguments: { start_date: "不是日期", end_date: "2026-11-22" },
      });
      const payload = JSON.parse(textOf(call)) as {
        status: string;
        error?: { code: string; message: string };
      };

      // 到了 mock ERP 适配器：它的业务校验会拒绝非法日期（VALIDATION_ERROR 来自适配器，
      // 不是来自 format）。关键是"没有被 format 挡住"。
      expect(payload.status).toBe("failed");
      expect(payload.error?.code).toBe("VALIDATION_ERROR");
      expect(payload.error?.message).toContain("日期格式");
    } finally {
      await client.close();
    }
  });
});

describe("D-21 __proto__ 与参数原型", () => {
  it("\\u005f_proto__ 转义后仍是 __proto__，被 HTTP 层拒绝", async () => {
    // JSON 里 "__proto__" 解码后就是 "__proto__"；reviver 按解码后的键名比较，绕不过去。
    const server = await serve();
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "erp_order_search", arguments: { a: 1 } },
    }).replace('"arguments":{"a":1}', '"arguments":{"\\u005f_proto__":{"x":1},"a":1}');

    // 先确认这份文本解析出来确实是 __proto__ 键（否则这条用例没测到点子上）
    const raw = JSON.parse(body) as { params: { arguments: Record<string, unknown> } };
    expect(Object.hasOwn(raw.params.arguments, "__proto__")).toBe(true);

    const response = await post(server.url, body, attribution());

    expect(response.status).toBe(400);
    expect(await response.text()).toContain("__proto__");
  });

  it("交给网关的参数是 null 原型对象", async () => {
    // 下游无论怎么沿原型链查（params.constructor、params.toString），
    // 都拿不到 Object.prototype 上的东西。
    const prototypes: unknown[] = [];
    const seenParams: Record<string, unknown>[] = [];
    const app = createDemoApp({ gatewaySecret: SECRET, orgId: "org-demo" });
    const spyApp = new PorticoMcpApp({
      gateway: {
        discover: (actor) => app.gateway.discover(actor),
        invoke: (actor, capabilityId, params, options) => {
          prototypes.push(Object.getPrototypeOf(params));
          seenParams.push({ ...params });
          return app.gateway.invoke(actor, capabilityId, params, options);
        },
      },
      registry: app.registry,
      bridge: app.bridge,
      gatewaySecret: SECRET,
    });

    const server = await startMcpServer({
      app: spyApp,
      config: { gatewaySecret: SECRET, orgId: "org-demo", host: "127.0.0.1", port: 0 },
    });
    running.push(server);

    const client = new Client({ name: "d21-proto", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: attribution() },
    });
    await client.connect(transport);
    try {
      await client.callTool({
        name: "erp_order_search",
        arguments: { start_date: "2026-11-01", end_date: "2026-11-22" },
      });
    } finally {
      await client.close();
    }

    expect(prototypes).toHaveLength(1);
    expect(prototypes[0]).toBeNull();
    expect(seenParams[0]).toEqual({ start_date: "2026-11-01", end_date: "2026-11-22" });
  });
});

describe("D-24 list_capabilities 不接受任何参数", () => {
  it("带多余参数时被拒，而不是静默忽略", async () => {
    const server = await serve();
    const client = new Client({ name: "d24", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: attribution() },
    });
    await client.connect(transport);

    try {
      const call = await client.callTool({
        name: "list_capabilities",
        arguments: { unexpected: 1 },
      });
      const payload = JSON.parse(textOf(call)) as {
        status: string;
        error: { code: string; message: string };
      };

      expect(payload.status).toBe("failed");
      expect(payload.error.code).toBe("VALIDATION_ERROR");
      expect(payload.error.message).toContain("unexpected");
    } finally {
      await client.close();
    }
  });

  it("不带参数时正常返回能力列表", async () => {
    const server = await serve();
    const client = new Client({ name: "d24", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: attribution() },
    });
    await client.connect(transport);

    try {
      const call = await client.callTool({ name: "list_capabilities", arguments: {} });
      const payload = JSON.parse(textOf(call)) as {
        capabilities: { capability_id: string }[];
      };

      expect(payload.capabilities.map((entry) => entry.capability_id)).toContain(
        "erp.order.search",
      );
    } finally {
      await client.close();
    }
  });
});

describe("真实 MCP 客户端经 HTTP 往返", () => {
  it("握手、列工具、带身份的调用一次成功", async () => {
    const server = await serve();
    const client = new Client({ name: "http-e2e", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: attribution() },
    });
    await client.connect(transport);

    try {
      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name)).toContain("erp_order_search");

      const call = await client.callTool({
        name: "erp_order_search",
        arguments: { start_date: "2026-11-01", end_date: "2026-11-22" },
      });
      const payload = JSON.parse(textOf(call)) as {
        status: string;
        result: { rows: { region: string }[] };
      };
      expect(payload.status).toBe("succeeded");
      expect(new Set(payload.result.rows.map((row) => row.region))).toEqual(
        new Set(["south-china"]),
      );
    } finally {
      await client.close();
    }
  });

  it("越权调用被拒，错误码可判断（不是 500）", async () => {
    const server = await serve();
    const client = new Client({ name: "http-e2e", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: attribution() },
    });
    await client.connect(transport);

    try {
      const call = await client.callTool({
        name: "erp_order_search",
        arguments: {
          start_date: "2026-11-01",
          end_date: "2026-11-22",
          region: "north-china",
        },
      });
      const payload = JSON.parse(textOf(call)) as {
        status: string;
        error: { code: string };
      };
      expect(payload.status).toBe("failed");
      expect(payload.error.code).toBe("FORBIDDEN");
    } finally {
      await client.close();
    }
  });

  it("缺少网关密钥时连握手都过不去（401，不再是工具层 UNAUTHORIZED）", async () => {
    // D-33 之后，密钥检查在 HTTP 层：未认证请求连 initialize 都拿不到，
    // 因此不会走到工具调用。原来那条"工具返回 UNAUTHORIZED"的断言已不成立。
    const server = await serve();
    const response = await post(server.url, JSON.stringify(INITIALIZE), {
      "x-obot-user-id": "U-1001",
      "x-obot-idp-groups": "portico-sales-south",
    });

    expect(response.status).toBe(401);
  });
});

function textOf(result: unknown): string {
  const content = (result as { content?: { type: string; text?: string }[] }).content;
  const first = content?.[0];
  if (first === undefined || typeof first.text !== "string") {
    throw new Error("工具返回值里没有文本内容");
  }
  return first.text;
}

/**
 * 用原始 socket 发一个 HTTP/1.1 请求，这样才发得出**重复的同名头**——
 * fetch/Headers 会把它们合并，而那正是这里要复现的形变。
 *
 * 也用来发畸形请求目标：WHATWG URL 解析失败的那条路径只有 raw socket 走得到。
 */
async function sendRawRequest(
  server: RunningMcpServer,
  headerLines: readonly string[],
  body = JSON.stringify(INITIALIZE),
  requestLine = "POST /mcp HTTP/1.1",
): Promise<string> {
  const socket = connect(server.port, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", () => {
      resolve();
    });
    socket.once("error", reject);
  });

  const request = [
    requestLine,
    `Host: 127.0.0.1:${String(server.port)}`,
    "Content-Type: application/json",
    "Accept: application/json, text/event-stream",
    `Content-Length: ${String(Buffer.byteLength(body))}`,
    "Connection: close",
    ...headerLines,
    "",
    body,
  ].join("\r\n");

  const chunks: Buffer[] = [];
  await new Promise<void>((resolve, reject) => {
    // 成功路径返回的是 SSE 流，不会 end();拿到第一批数据（状态行 + 头）就够了
    socket.once("data", (chunk: Buffer) => {
      chunks.push(chunk);
      socket.destroy();
      resolve();
    });
    socket.once("error", reject);
    socket.write(request);
  });

  return Buffer.concat(chunks).toString("utf8");
}

describe("list_capabilities 的 INTERNAL 也要记日志", () => {
  it("控制工具抛非 PorticoError 时记 mcp.internal_error，且回给调用方只有 INTERNAL", async () => {
    // runTool 已经记了；控制工具走的是 buildMcpServer 里另一段代码，
    // 之前那段是静默的。这里锁住"两条路径都记"。
    const logs: LogSink = [];
    const demo = createDemoApp({ gatewaySecret: SECRET, orgId: "org-demo" });
    const brokenRegistry = {
      discover: (): never => {
        throw new RangeError("注册中心内部炸了：不要进日志");
      },
      latest: (capabilityId: string): unknown => demo.registry.latest(capabilityId),
      canDiscover: (...args: Parameters<typeof demo.registry.canDiscover>): boolean =>
        demo.registry.canDiscover(...args),
    } as unknown as typeof demo.registry;

    const app = new PorticoMcpApp({
      gateway: demo.gateway,
      registry: brokenRegistry,
      bridge: demo.bridge,
      gatewaySecret: SECRET,
    });
    const server = await startMcpServer({
      app,
      config: { gatewaySecret: SECRET, orgId: "org-demo", host: "127.0.0.1", port: 0 },
      logger: (line: string): void => {
        logs.push(line);
      },
    });
    running.push(server);

    const client = new Client({ name: "ctl-internal", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: attribution() },
    });
    await client.connect(transport);

    try {
      const call = await client.callTool({ name: "list_capabilities", arguments: {} });
      const payload = JSON.parse(textOf(call)) as {
        status: string;
        error: { code: string; message: string };
      };

      expect(payload.status).toBe("failed");
      expect(payload.error.code).toBe("INTERNAL");
      expect(payload.error.message).toBe("服务内部错误");
      expect(JSON.stringify(payload)).not.toContain("注册中心内部炸了");
    } finally {
      await client.close();
    }

    const internal = logs
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((event) => event["event"] === "mcp.internal_error");
    expect(internal, `没有记录内部错误日志，实际日志：${JSON.stringify(logs)}`).toBeDefined();
    expect(internal?.["reason"]).toBe("RangeError");
    expect(internal?.["tool"]).toBe("list_capabilities");
    expect(logs.join("\n")).not.toContain("注册中心内部炸了");
  });
});

describe("logger 抛错不能影响请求", () => {
  it("注入的 logger 每次调用都抛，工具调用照常成功", async () => {
    // logger 是调用方注入的；它抛错的话，如果没有 try/catch，
    // 异常会顺着 logMcpEvent → handleRequest → 外层 .catch 走，
    // 把一次成功的调用变成 500（甚至重新引入 B5-1 那类未处理拒绝）。
    const app = createDemoApp({ gatewaySecret: SECRET, orgId: "org-demo" });
    const server = await startMcpServer({
      app,
      config: { gatewaySecret: SECRET, orgId: "org-demo", host: "127.0.0.1", port: 0 },
      logger: (): void => {
        throw new Error("logger 自己坏了");
      },
    });
    running.push(server);

    const client = new Client({ name: "bad-logger", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: attribution() },
    });
    await client.connect(transport);

    try {
      const call = await client.callTool({
        name: "erp_order_search",
        arguments: { start_date: "2026-11-01", end_date: "2026-11-22" },
      });
      const payload = JSON.parse(textOf(call)) as {
        status: string;
        result: { rows: { region: string }[] };
      };

      expect(payload.status).toBe("succeeded");
      expect(new Set(payload.result.rows.map((row) => row.region))).toEqual(
        new Set(["south-china"]),
      );
    } finally {
      await client.close();
    }
  });

  it("logger 抛错时，被拒绝的请求仍然拿到正确的错误码", async () => {
    const app = createDemoApp({ gatewaySecret: SECRET, orgId: "org-demo" });
    const server = await startMcpServer({
      app,
      config: { gatewaySecret: SECRET, orgId: "org-demo", host: "127.0.0.1", port: 0 },
      logger: (): void => {
        throw new Error("logger 自己坏了");
      },
    });
    running.push(server);

    // 401 路径也写日志，同样不能被 logger 拖垮
    const response = await post(server.url, JSON.stringify(INITIALIZE), {});
    expect(response.status).toBe(401);
  });
});

describe("D-21 tools/list 的 schema 经线路与契约原文一致", () => {
  it("经真实 SDK 客户端拿回的 input_schema 等于契约原文（只读能力不改写）", async () => {
    // 这一条补上第 5 轮 §2 e 指出的缺口：原来只有"内存里自己和自己比"，
    // 没有经过 tools/list 这条线路。
    const server = await serve();
    const demo = createDemoApp({ gatewaySecret: SECRET, orgId: "org-demo" });
    const contract = demo.registry.latest("erp.order.search");
    if (contract === null) {
      throw new Error("缺少契约");
    }

    const client = new Client({ name: "schema-wire", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: attribution() },
    });
    await client.connect(transport);

    try {
      const tools = await client.listTools();
      const tool = tools.tools.find((candidate) => candidate.name === "erp_order_search");
      expect(tool).toBeDefined();

      // 经过 JSON 线路之后逐字段相等（normalize 掉 undefined 之类的内存差异）
      expect(tool?.inputSchema).toEqual(
        JSON.parse(JSON.stringify(contract.inputSchema)) as Record<string, unknown>,
      );
      // 只读能力不注入幂等键
      const properties = (tool?.inputSchema.properties ?? {}) as Record<string, unknown>;
      expect(Object.hasOwn(properties, "idempotency_key")).toBe(false);
    } finally {
      await client.close();
    }
  });

  it("有副作用的能力经线路拿回的 schema 带幂等键约束", async () => {
    const server = await serve();
    const client = new Client({ name: "schema-wire", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: attribution() },
    });
    await client.connect(transport);

    try {
      const tools = await client.listTools();
      const tool = tools.tools.find((candidate) => candidate.name === "crm_customer_update_note");
      const properties = (tool?.inputSchema.properties ?? {}) as Record<
        string,
        Record<string, unknown>
      >;
      const key = properties["idempotency_key"];

      expect(key?.["minLength"]).toBe(1);
      expect(key?.["maxLength"]).toBe(128);
      expect(key?.["pattern"]).toBe("^[A-Za-z0-9._:-]+$");
    } finally {
      await client.close();
    }
  });
});

/** createDemoApp 内部是 LocalGateway，审计落点可以直接取；类型上 GatewayPort 没有它。 */
function auditorOf(app: PorticoMcpApp): AuditSink {
  return (app.gateway as unknown as { auditor: AuditSink }).auditor;
}

describe("S-9 工具返回里带本次调用的 trace_id", () => {
  it("成功调用返回的 payload 里有 trace_id，且能用它在审计里定位到这一次", async () => {
    // §15 第 3 条要求 smoke 按**本次调用**的 trace 查审计，而不是"取最近一条"。
    // 要做到这点，trace 必须从工具返回里带出来——它本来就在 InvocationResult 上，
    // 只是原来没进 payload。错误响应早就有 trace_id（details 里），成功响应现在一致。
    const demo = createDemoApp({ gatewaySecret: SECRET, orgId: "org-demo" });
    const server = await startMcpServer({
      app: demo,
      config: { gatewaySecret: SECRET, orgId: "org-demo", host: "127.0.0.1", port: 0 },
    });
    running.push(server);

    const client = new Client({ name: "trace-id", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: attribution() },
    });
    await client.connect(transport);

    let payload: Record<string, unknown>;
    try {
      const call = await client.callTool({
        name: "erp_order_search",
        arguments: { start_date: "2026-11-01", end_date: "2026-11-22" },
      });
      payload = JSON.parse(textOf(call)) as Record<string, unknown>;
    } finally {
      await client.close();
    }

    expect(payload["status"]).toBe("succeeded");
    const traceId = payload["trace_id"];
    expect(typeof traceId).toBe("string");

    const events = await auditorOf(demo).findByTrace(traceId as string);
    expect(events.length).toBeGreaterThan(0);
    expect(events[0]?.capabilityId).toBe("erp.order.search");
    // 只读操作只有一条 outcome
    expect(events.map((event) => event.phase)).toEqual(["outcome"]);
  });

  it("写操作返回的 trace_id 对得上 attempt 与 outcome 两条审计", async () => {
    const demo = createDemoApp({ gatewaySecret: SECRET, orgId: "org-demo" });
    const server = await startMcpServer({
      app: demo,
      config: { gatewaySecret: SECRET, orgId: "org-demo", host: "127.0.0.1", port: 0 },
    });
    running.push(server);

    const client = new Client({ name: "trace-id", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: attribution() },
    });
    await client.connect(transport);

    let payload: Record<string, unknown>;
    try {
      const call = await client.callTool({
        name: "crm_customer_update_note",
        arguments: {
          customer_id: "C-1001",
          note: "跟进",
          expected_version: 3,
          idempotency_key: "trace-two-1",
        },
      });
      payload = JSON.parse(textOf(call)) as Record<string, unknown>;
    } finally {
      await client.close();
    }

    expect(payload["status"]).toBe("succeeded");
    const events = await auditorOf(demo).findByTrace(payload["trace_id"] as string);
    expect(events.map((event) => event.phase)).toEqual(["attempt", "outcome"]);
  });
});
