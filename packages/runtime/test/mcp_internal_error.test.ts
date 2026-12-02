/**
 * `runTool` 的非 PorticoError 分支：回给调用方的仍然只有 INTERNAL，
 * 但要**记一行**结构化日志，否则这类失败在服务端既没有审计也没有痕迹。
 *
 * 日志的约束（与 http.ts 的整体原则一致）：只记错误的构造函数名，
 * 不记 message、不记 stack——message 里可能带上游数据（客户名、订单号、
 * 甚至 SQL 片段），一旦进日志就会顺着采集系统扩散。
 *
 * 必须走真实 HTTP：归属头是从 `requestInfo.headers` 取的，
 * InMemoryTransport 不提供 HTTP 上下文，到不了这条分支。
 */
import { afterEach, describe, expect, it } from "vitest";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import {
  GroupPolicy,
  IdentityBridge,
  PorticoMcpApp,
  startMcpServer,
  type GatewayPort,
  type InvocationResult,
  type RunningMcpServer,
} from "../src/index.ts";
import { makeRegistry } from "./fixtures.ts";

const SECRET = "internal-error-secret-1234";

/** 日志里绝不该出现的上游数据。 */
const UPSTREAM_SECRET = "C-1001-上游机密-不要进日志";

/** 抛非 PorticoError 的网关：模拟适配器/驱动层面的意外错误。 */
class ExplodingGateway implements GatewayPort {
  // 不带停用名单的网关：发现结果与注册中心一致（listCapabilities 走网关，见 R10-03）
  discover(actor: Parameters<GatewayPort["discover"]>[0]): ReturnType<GatewayPort["discover"]> {
    return makeRegistry().discover(actor);
  }

  invoke(): Promise<InvocationResult> {
    // TypeError 是"非 PorticoError"的典型代表：适配器里 null 解引用之类
    return Promise.reject(new TypeError(`读取上游失败：${UPSTREAM_SECRET}`));
  }
}

function makeApp(): PorticoMcpApp {
  const registry = makeRegistry();
  const bridge = new IdentityBridge(
    {
      "portico-sales-south": new GroupPolicy({
        permissions: ["erp.order.read"],
        scope: { region: ["south-china"] },
      }),
    },
    { orgId: "org-demo" },
  );
  return new PorticoMcpApp({
    gateway: new ExplodingGateway(),
    registry,
    bridge,
    gatewaySecret: SECRET,
  });
}

const running: RunningMcpServer[] = [];

afterEach(async () => {
  while (running.length > 0) {
    await running.pop()?.close();
  }
});

interface ToolPayload {
  readonly status: string;
  readonly error?: { readonly code: string; readonly message: string };
}

async function callTool(logs: string[]): Promise<ToolPayload> {
  const server = await startMcpServer({
    app: makeApp(),
    config: { gatewaySecret: SECRET, orgId: "org-demo", host: "127.0.0.1", port: 0 },
    logger: (line: string): void => {
      logs.push(line);
    },
  });
  running.push(server);

  const client = new Client({ name: "internal-error", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: {
      headers: {
        "x-portico-gateway-secret": SECRET,
        "x-obot-user-id": "U-1001",
        "x-obot-idp-groups": "portico-sales-south",
      },
    },
  });
  await client.connect(transport);

  try {
    const result = await client.callTool({
      name: "erp_order_search",
      arguments: { start_date: "2026-11-01", end_date: "2026-11-22" },
    });
    const content = (result as { content?: { text?: string }[] }).content;
    return JSON.parse(content?.[0]?.text ?? "{}") as ToolPayload;
  } finally {
    await client.close();
  }
}

describe("runTool 的非 PorticoError 分支", () => {
  it("调用方只拿到 INTERNAL，看不到内部细节", async () => {
    const logs: string[] = [];
    const payload = await callTool(logs);

    expect(payload.status).toBe("failed");
    expect(payload.error?.code).toBe("INTERNAL");
    expect(payload.error?.message).toBe("服务内部错误");
    // 上游数据不能回给调用方
    expect(JSON.stringify(payload)).not.toContain(UPSTREAM_SECRET);
  });

  it("会记一行 mcp.internal_error：只有构造函数名，没有 message", async () => {
    const logs: string[] = [];
    await callTool(logs);

    const line = logs.find((entry) => entry.includes("mcp.internal_error"));
    expect(line, `没有记录内部错误日志，实际日志：${JSON.stringify(logs)}`).toBeDefined();

    const parsed = JSON.parse(line ?? "{}") as Record<string, unknown>;
    expect(parsed["event"]).toBe("mcp.internal_error");
    // 只记构造函数名，够定位"是哪一类错误"，又不泄露内容
    expect(parsed["reason"]).toBe("TypeError");
    expect(parsed["tool"]).toBe("erp_order_search");
    // trace 由 HTTP 层生成并与其它行同形（mcp_...）；这里只断言非空且是字符串
    expect(typeof parsed["trace"]).toBe("string");
    expect(parsed["trace"]).not.toBe("");
    // 字段集合固定：不多带 message / stack
    expect(Object.keys(parsed).sort()).toEqual(["event", "reason", "tool", "trace"]);
  });

  it("日志里不含 message 原文与 stack", async () => {
    const logs: string[] = [];
    await callTool(logs);

    const all = logs.join("\n");
    expect(all).not.toContain(UPSTREAM_SECRET);
    expect(all).not.toContain("读取上游失败");
    expect(all).not.toContain("at ");
  });

  it("工具层的 trace 与同一请求的 HTTP 层日志一致", async () => {
    const logs: string[] = [];
    await callTool(logs);

    const events = logs.map((line) => JSON.parse(line) as Record<string, unknown>);
    const internal = events.find((event) => event["event"] === "mcp.internal_error");
    expect(internal?.["trace"]).toBeDefined();

    // 同一次 tools/call 的 HTTP 层"完成"行必须带同一个 trace。
    // 一个客户端会话里有多次请求（initialize、tools/list、tools/call……），
    // 所以要找"存在一条完成行的 trace 与之相同"，而不是取第一条。
    const completionTraces = events
      .filter((event) => event["event"] === "mcp.完成")
      .map((event) => event["trace"]);

    expect(completionTraces).toContain(internal?.["trace"]);
  });
});

describe("日志注入是可选的", () => {
  it("不传 logger 时行为不变（不抛错，仍然回 INTERNAL）", async () => {
    const server = await startMcpServer({
      app: makeApp(),
      config: { gatewaySecret: SECRET, orgId: "org-demo", host: "127.0.0.1", port: 0 },
    });
    running.push(server);

    const client = new Client({ name: "no-logger", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: {
        headers: {
          "x-portico-gateway-secret": SECRET,
          "x-obot-user-id": "U-1001",
          "x-obot-idp-groups": "portico-sales-south",
        },
      },
    });
    await client.connect(transport);

    try {
      const result = await client.callTool({
        name: "erp_order_search",
        arguments: { start_date: "2026-11-01", end_date: "2026-11-22" },
      });
      const content = (result as { content?: { text?: string }[] }).content;
      const payload = JSON.parse(content?.[0]?.text ?? "{}") as ToolPayload;

      expect(payload.status).toBe("failed");
      expect(payload.error?.code).toBe("INTERNAL");
    } finally {
      await client.close();
    }
  });
});
