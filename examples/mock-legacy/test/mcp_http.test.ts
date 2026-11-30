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
  findDuplicateHeaders,
  parseJsonStrict,
  startMcpServer,
  type RunningMcpServer,
} from "@portico/runtime";

import { createDemoApp } from "../src/mcp-demo.ts";

const SECRET = "http-test-secret-1234567";

const running: RunningMcpServer[] = [];

async function serve(): Promise<RunningMcpServer> {
  const app = createDemoApp({ gatewaySecret: SECRET, orgId: "org-demo" });
  const server = await startMcpServer({
    app,
    config: { gatewaySecret: SECRET, orgId: "org-demo", host: "127.0.0.1", port: 0 },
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

  it("缺少网关密钥时工具调用被拒（UNAUTHORIZED）", async () => {
    const server = await serve();
    const client = new Client({ name: "http-e2e", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: {
        headers: { "x-obot-user-id": "U-1001", "x-obot-idp-groups": "portico-sales-south" },
      },
    });
    await client.connect(transport);

    try {
      const call = await client.callTool({
        name: "erp_order_search",
        arguments: { start_date: "2026-11-01", end_date: "2026-11-22" },
      });
      const payload = JSON.parse(textOf(call)) as {
        status: string;
        error: { code: string };
      };
      expect(payload.status).toBe("failed");
      expect(payload.error.code).toBe("UNAUTHORIZED");
    } finally {
      await client.close();
    }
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
 */
async function sendRawRequest(
  server: RunningMcpServer,
  headerLines: readonly string[],
  body = JSON.stringify(INITIALIZE),
): Promise<string> {
  const socket = connect(server.port, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", () => {
      resolve();
    });
    socket.once("error", reject);
  });

  const request = [
    "POST /mcp HTTP/1.1",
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
