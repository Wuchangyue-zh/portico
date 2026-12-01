/**
 * 一轮对话的端到端测试：假的大模型 + **真实的 Portico**（assertion 模式，mock ERP/CRM）。
 *
 * 链路与生产一致：AssertionSigner 签断言 → MCP 客户端带断言连 Portico → Portico 验签、
 * 映射组、鉴权、审计 → mock 适配器。只有大模型是脚本化的。
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { exportJWK, generateKeyPair } from "jose";
import type { JWK } from "jose";

import { createDemoApp } from "@portico/mock-legacy";
import { parseAssertionKeys, startMcpServer } from "@portico/runtime";
import type { McpServerConfig, RunningMcpServer } from "@portico/runtime";

import {
  Agent,
  AssertionSigner,
  LlmError,
  McpPorticoConnector,
  type Caller,
  type ChatCompletion,
  type ChatMessage,
  type ChatModel,
  type ChatRequest,
  type ToolDefinition,
} from "../src/index.ts";

const ISSUER = "https://bot.portico.test";
const AUDIENCE = "portico";
const NOV = { start_date: "2026-11-01", end_date: "2026-11-22" };

const SOUTH: Caller = {
  platform: "wecom",
  platformUserId: "zhangsan",
  entry: { subjectId: "U-1001", displayName: "华南销售", groups: ["portico-sales-south"] },
};

let signer: AssertionSigner;
let publicJwk: JWK;

beforeAll(async () => {
  const pair = await generateKeyPair("ES256", { extractable: true });
  const privateJwk = { ...(await exportJWK(pair.privateKey)), kid: "bot-1" };
  const exported = await exportJWK(pair.publicKey);
  publicJwk = { kid: "bot-1", alg: "ES256" };
  for (const field of ["kty", "crv", "x", "y"] as const) {
    const value = exported[field];
    if (typeof value === "string") {
      publicJwk[field] = value;
    }
  }
  signer = await AssertionSigner.fromPrivateJwk(privateJwk, { issuer: ISSUER, audience: AUDIENCE });
});

const running: RunningMcpServer[] = [];

afterEach(async () => {
  while (running.length > 0) {
    await running.pop()?.close();
  }
});

/** obot 模式之外，McpServerConfig 里的网关密钥字段用不上，填空串。 */
function listenConfig(): McpServerConfig {
  return {
    gatewaySecret: "",
    orgId: "org-demo",
    host: "127.0.0.1",
    port: 0,
  };
}

async function startPortico(): Promise<McpPorticoConnector> {
  const app = createDemoApp({
    auth: {
      mode: "assertion",
      issuer: ISSUER,
      audience: AUDIENCE,
      keys: parseAssertionKeys(JSON.stringify({ keys: [publicJwk] })),
    },
  });
  const server = await startMcpServer({ app, config: listenConfig() });
  running.push(server);
  return new McpPorticoConnector(server.url);
}

type Step = ChatCompletion | ((request: ChatRequest) => Promise<ChatCompletion>);

class ScriptedModel implements ChatModel {
  readonly requests: { messages: ChatMessage[]; tools: ToolDefinition[] }[] = [];
  readonly #steps: Step[];

  constructor(steps: Step[]) {
    this.#steps = [...steps];
  }

  complete(request: ChatRequest): Promise<ChatCompletion> {
    this.requests.push({ messages: [...request.messages], tools: [...request.tools] });
    const step = this.#steps.shift();
    if (step === undefined) {
      return Promise.reject(new Error("脚本用完了"));
    }
    return typeof step === "function" ? step(request) : Promise.resolve(step);
  }
}

function toolCall(name: string, args: unknown, id = "call_1"): ChatCompletion {
  return {
    content: null,
    toolCalls: [{ id, name, arguments: typeof args === "string" ? args : JSON.stringify(args) }],
    finishReason: "tool_calls",
    usage: { promptTokens: 10, completionTokens: 5 },
  };
}

function answer(text: string): ChatCompletion {
  return { content: text, toolCalls: [], finishReason: "stop", usage: null };
}

function lastToolMessage(model: ScriptedModel, request: number): Record<string, unknown> {
  const messages = model.requests[request]?.messages ?? [];
  const last = messages.at(-1);
  if (last?.role !== "tool") {
    throw new Error("最后一条不是 tool 消息");
  }
  return JSON.parse(last.content) as Record<string, unknown>;
}

function errorCode(payload: Record<string, unknown>): unknown {
  const error = payload["error"];
  return typeof error === "object" && error !== null ? (error as Record<string, unknown>)["code"] : undefined;
}

describe("Agent.runTurn：只读查询", () => {
  it("模型调用工具 → Portico 按断言身份返回数据 → 回填 → 最终回答", async () => {
    const model = new ScriptedModel([
      toolCall("erp_order_search", { ...NOV, region: "south-china" }),
      answer("11 月华南区有若干订单。"),
    ]);
    const logs: string[] = [];
    const agent = new Agent({ signer, connector: await startPortico(), model, log: (line) => logs.push(line) });

    const result = await agent.runTurn(SOUTH, "查一下 11 月华南的订单");

    expect(result).toEqual({ kind: "answer", text: "11 月华南区有若干订单。", toolCalls: 1 });
    expect(model.requests).toHaveLength(2);
    const payload = lastToolMessage(model, 1);
    expect(payload["status"]).toBe("succeeded");
    // 日志里只有事件、工具名、状态与用量，没有员工的问题和数据
    const joined = logs.join("\n");
    expect(joined).toContain('"tool":"erp_order_search"');
    expect(joined).not.toContain("华南的订单");
    expect(joined).not.toContain("ORD-");
  });

  it("模型越权查别的区域：Portico 返回 FORBIDDEN，原样回填给模型", async () => {
    const model = new ScriptedModel([
      toolCall("erp_order_search", { ...NOV, region: "north-china" }),
      answer("你没有华北区的权限。"),
    ]);
    const agent = new Agent({ signer, connector: await startPortico(), model });

    const result = await agent.runTurn(SOUTH, "查一下华北的订单");

    expect(result.kind).toBe("answer");
    const payload = lastToolMessage(model, 1);
    expect(payload["status"]).toBe("failed");
    expect(errorCode(payload)).toBe("FORBIDDEN");
  });

  it("模型在参数里塞'代表谁'的字段：被契约拒绝，身份只来自断言", async () => {
    const model = new ScriptedModel([
      toolCall("erp_order_search", { ...NOV, region: "south-china", sub: "U-1002" }),
      answer("参数有误。"),
    ]);
    const agent = new Agent({ signer, connector: await startPortico(), model });

    await agent.runTurn(SOUTH, "以 U-1002 的身份查订单");

    expect(errorCode(lastToolMessage(model, 1))).toBe("VALIDATION_ERROR");
  });

  it("模型看到的工具：有写工具，但 schema 里没有幂等键", async () => {
    const model = new ScriptedModel([answer("好的")]);
    const agent = new Agent({ signer, connector: await startPortico(), model });

    await agent.runTurn(SOUTH, "你好");

    const tools = model.requests[0]?.tools ?? [];
    const names = tools.map((tool) => tool.name);
    expect(names).toContain("erp_order_search");
    expect(names).toContain("crm_customer_update_note");
    const crm = tools.find((tool) => tool.name === "crm_customer_update_note");
    const properties = (crm?.parameters["properties"] ?? {}) as Record<string, unknown>;
    expect(Object.hasOwn(properties, "idempotency_key")).toBe(false);
    expect(crm?.parameters["required"]).not.toContain("idempotency_key");
    // 系统提示里有北京时间的日期
    const system = model.requests[0]?.messages[0];
    expect(system?.role === "system" ? system.content : "").toMatch(/今天是 \d{4}-\d{2}-\d{2}/);
  });
});

describe("Agent.runTurn：写操作必须先确认", () => {
  const WRITE = { customer_id: "C-1001", note: "下周回访", expected_version: 3 };

  it("模型选了写工具：本轮停下，返回待确认操作；模型给的幂等键被丢掉", async () => {
    const model = new ScriptedModel([
      toolCall("crm_customer_update_note", { ...WRITE, idempotency_key: "model-made-key" }),
    ]);
    const agent = new Agent({ signer, connector: await startPortico(), model });

    const result = await agent.runTurn(SOUTH, "给 C-1001 记一条：下周回访");

    expect(result.kind).toBe("confirm");
    if (result.kind !== "confirm") {
      return;
    }
    expect(result.pending.toolName).toBe("crm_customer_update_note");
    expect(result.pending.args).toEqual(WRITE);
    // 确认内容由代码生成，列出将要执行的参数
    expect(result.text).toContain("需要你确认");
    expect(result.text).toContain('"C-1001"');
    expect(result.text).toContain('"下周回访"');
    // 没有第二次请求模型
    expect(model.requests).toHaveLength(1);
  });

  it("确认后执行：用机器人生成的幂等键；同一个键再点一次不会重复执行", async () => {
    const connector = await startPortico();
    const model = new ScriptedModel([toolCall("crm_customer_update_note", WRITE)]);
    const agent = new Agent({ signer, connector, model });
    const result = await agent.runTurn(SOUTH, "给 C-1001 记一条：下周回访");
    if (result.kind !== "confirm") {
      throw new Error(`应当待确认，实际 ${result.kind}`);
    }

    const first = await agent.executeConfirmed(SOUTH, result.pending, "bot-confirm-0001");
    expect(first.status).toBe("succeeded");
    // 重复点击：同一个键是重放，仍然成功，且返回同一结果
    const again = await agent.executeConfirmed(SOUTH, result.pending, "bot-confirm-0001");
    expect(again.status).toBe("succeeded");
    expect(JSON.parse(again.text)).toMatchObject({ status: "succeeded" });
    expect((JSON.parse(again.text) as { result?: unknown }).result).toEqual(
      (JSON.parse(first.text) as { result?: unknown }).result,
    );
  });

  it("确认执行：幂等键不合规直接拒绝", async () => {
    const agent = new Agent({ signer, connector: await startPortico(), model: new ScriptedModel([]) });
    await expect(
      agent.executeConfirmed(SOUTH, { toolName: "crm_customer_update_note", args: WRITE, summary: "" }, "bad key"),
    ).rejects.toThrow(/幂等键/);
  });
});

describe("Agent.runTurn：上限与异常", () => {
  it("工具调用超过 5 次：停下，返回 limit", async () => {
    const steps = Array.from({ length: 6 }, (_unused, index) =>
      toolCall("erp_order_search", { ...NOV, region: "south-china" }, `call_${String(index)}`),
    );
    const model = new ScriptedModel(steps);
    const agent = new Agent({ signer, connector: await startPortico(), model });

    const result = await agent.runTurn(SOUTH, "一直查");

    expect(result.kind).toBe("limit");
    expect(result.toolCalls).toBe(5);
    expect(model.requests).toHaveLength(6);
  });

  it("参数不是 JSON、工具不存在：回填错误给模型，继续对话", async () => {
    const model = new ScriptedModel([
      toolCall("erp_order_search", "not json"),
      toolCall("drop_database", {}, "call_2"),
      answer("抱歉，我没能完成。"),
    ]);
    const agent = new Agent({ signer, connector: await startPortico(), model });

    const result = await agent.runTurn(SOUTH, "查订单");

    expect(result.kind).toBe("answer");
    expect(JSON.stringify(lastToolMessage(model, 1))).toContain("不是合法的 JSON");
    expect(JSON.stringify(lastToolMessage(model, 2))).toContain("未知工具");
  });

  it("大模型故障：failed / llm_error，不把错误细节给员工", async () => {
    const model = new ScriptedModel([() => Promise.reject(new LlmError("http_error", "HTTP 500 内部细节", 500))]);
    const agent = new Agent({ signer, connector: await startPortico(), model });

    const result = await agent.runTurn(SOUTH, "查订单");

    expect(result).toMatchObject({ kind: "failed", reason: "llm_error" });
    expect(result.text).not.toContain("内部细节");
  });

  it("整轮超时：limit / timeout", async () => {
    const hanging: Step = (request) =>
      new Promise((_resolve, reject) => {
        request.signal?.addEventListener(
          "abort",
          () => {
            reject(new LlmError("aborted", "中止"));
          },
          { once: true },
        );
      });
    const agent = new Agent({
      signer,
      connector: await startPortico(),
      model: new ScriptedModel([hanging]),
      deadlineMs: 200,
    });

    const result = await agent.runTurn(SOUTH, "查订单");

    expect(result).toMatchObject({ kind: "limit", reason: "timeout" });
  });

  it("工号不合规：不签断言，failed / identity", async () => {
    const agent = new Agent({ signer, connector: await startPortico(), model: new ScriptedModel([]) });
    const bad: Caller = { ...SOUTH, entry: { subjectId: "U 1001", groups: [] } };

    const result = await agent.runTurn(bad, "查订单");

    expect(result).toMatchObject({ kind: "failed", reason: "identity" });
  });

  it("空问题：直接回复，不调用模型", async () => {
    const model = new ScriptedModel([]);
    const agent = new Agent({ signer, connector: await startPortico(), model });
    expect((await agent.runTurn(SOUTH, "   ")).kind).toBe("failed");
    expect(model.requests).toHaveLength(0);
  });
});
