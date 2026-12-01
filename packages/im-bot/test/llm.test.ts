/**
 * OpenAI 兼容客户端：用假的 fetch 验证请求格式与响应解析。
 *
 * 请求与响应的字段形状来自 2026-12-01 对 deepseek-flash 的实测（认证设计 §11.6）。
 */
import { describe, expect, it } from "vitest";

import { LlmError, OpenAiCompatibleChatModel, type ChatMessage } from "../src/index.ts";

const CREDENTIAL = "test-credential-0001";

interface Captured {
  url: string;
  init: RequestInit | undefined;
}

function urlOf(input: string | URL | Request): string {
  if (typeof input === "string") {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
}

function fakeFetch(status: number, body: unknown, captured: Captured[]): typeof fetch {
  return (input, init) => {
    captured.push({ url: urlOf(input), init });
    const text = typeof body === "string" ? body : JSON.stringify(body);
    return Promise.resolve(new Response(text, { status }));
  };
}

function model(fetchImpl: typeof fetch, baseUrl = "https://api.deepseek.com"): OpenAiCompatibleChatModel {
  return new OpenAiCompatibleChatModel({ baseUrl, model: "deepseek-flash", credential: CREDENTIAL, fetch: fetchImpl });
}

/** 实测形状：带 reasoning_content、tool_calls 的 arguments 是 JSON 字符串。 */
const TOOL_CALL_RESPONSE = {
  model: "deepseek-flash",
  choices: [
    {
      finish_reason: "tool_calls",
      message: {
        role: "assistant",
        content: "我来为您查询。",
        reasoning_content: "用户想查华南区的订单……",
        tool_calls: [
          {
            id: "call_00_abc",
            type: "function",
            function: {
              name: "erp_order_search",
              arguments: '{"start_date": "2026-11-01", "end_date": "2026-11-30", "region": "south-china"}',
            },
          },
        ],
      },
    },
  ],
  usage: { prompt_tokens: 444, completion_tokens: 130, total_tokens: 574 },
};

function bodyOf(captured: Captured): Record<string, unknown> {
  const raw = captured.init?.body;
  return JSON.parse(typeof raw === "string" ? raw : "{}") as Record<string, unknown>;
}

function headerOf(captured: Captured, name: string): string | null {
  return new Headers(captured.init?.headers).get(name);
}

describe("OpenAiCompatibleChatModel：请求", () => {
  it("地址、方法、鉴权头、模型、非流式、工具定义", async () => {
    const captured: Captured[] = [];
    await model(fakeFetch(200, TOOL_CALL_RESPONSE, captured), "https://api.deepseek.com/").complete({
      messages: [{ role: "user", content: "hi" }],
      tools: [{ name: "erp_order_search", description: "查订单", parameters: { type: "object" } }],
    });
    const [first] = captured;
    expect(first?.url).toBe("https://api.deepseek.com/chat/completions");
    expect(first?.init?.method).toBe("POST");
    expect(headerOf(first ?? { url: "", init: undefined }, "authorization")).toBe(`Bearer ${CREDENTIAL}`);
    const body = bodyOf(first ?? { url: "", init: undefined });
    expect(body["model"]).toBe("deepseek-flash");
    expect(body["stream"]).toBe(false);
    expect(body["tool_choice"]).toBe("auto");
    expect(body["tools"]).toEqual([
      { type: "function", function: { name: "erp_order_search", description: "查订单", parameters: { type: "object" } } },
    ]);
  });

  it("assistant 的 tool_calls 与 tool 消息按 OpenAI 格式回填，且请求里没有 reasoning_content", async () => {
    const captured: Captured[] = [];
    const messages: ChatMessage[] = [
      { role: "system", content: "s" },
      { role: "user", content: "u" },
      {
        role: "assistant",
        content: "我来为您查询。",
        toolCalls: [{ id: "call_00_abc", name: "erp_order_search", arguments: "{}" }],
      },
      { role: "tool", toolCallId: "call_00_abc", content: '{"status":"succeeded"}' },
    ];
    await model(fakeFetch(200, TOOL_CALL_RESPONSE, captured)).complete({ messages, tools: [] });
    const body = bodyOf(captured[0] ?? { url: "", init: undefined });
    expect(body["messages"]).toEqual([
      { role: "system", content: "s" },
      { role: "user", content: "u" },
      {
        role: "assistant",
        content: "我来为您查询。",
        tool_calls: [{ id: "call_00_abc", type: "function", function: { name: "erp_order_search", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "call_00_abc", content: '{"status":"succeeded"}' },
    ]);
    expect(JSON.stringify(body)).not.toContain("reasoning_content");
    // 没有工具时不发 tools / tool_choice
    expect(Object.hasOwn(body, "tools")).toBe(false);
    expect(Object.hasOwn(body, "tool_choice")).toBe(false);
  });
});

describe("OpenAiCompatibleChatModel：响应", () => {
  it("解析 tool_calls、content、finish_reason、用量；结果里没有 reasoning_content", async () => {
    const completion = await model(fakeFetch(200, TOOL_CALL_RESPONSE, [])).complete({ messages: [], tools: [] });
    expect(completion.content).toBe("我来为您查询。");
    expect(completion.finishReason).toBe("tool_calls");
    expect(completion.toolCalls).toEqual([
      {
        id: "call_00_abc",
        name: "erp_order_search",
        arguments: '{"start_date": "2026-11-01", "end_date": "2026-11-30", "region": "south-china"}',
      },
    ]);
    expect(completion.usage).toEqual({ promptTokens: 444, completionTokens: 130 });
    expect(JSON.stringify(completion)).not.toContain("reasoning");
  });

  it("没有 tool_calls、content 为 null：都能解析", async () => {
    const completion = await model(
      fakeFetch(200, { choices: [{ finish_reason: "stop", message: { role: "assistant", content: null } }] }, []),
    ).complete({ messages: [], tools: [] });
    expect(completion.content).toBeNull();
    expect(completion.toolCalls).toEqual([]);
    expect(completion.usage).toBeNull();
  });

  it("格式不对：bad_response", async () => {
    const cases: unknown[] = [
      "not json",
      { choices: [] },
      { choices: [{ message: { content: 1 } }] },
      { choices: [{ message: { tool_calls: {} } }] },
      { choices: [{ message: { tool_calls: [{ id: "c", function: { name: "x", arguments: {} } }] } }] },
      { choices: [{ message: { tool_calls: [{ id: "c", function: { name: "bad name", arguments: "{}" } }] } }] },
      { choices: [{ message: { tool_calls: [{ function: { name: "x", arguments: "{}" } }] } }] },
      { choices: [{ message: { tool_calls: [{ id: "c", type: "code", function: { name: "x", arguments: "{}" } }] } }] },
    ];
    for (const body of cases) {
      await expect(model(fakeFetch(200, body, [])).complete({ messages: [], tools: [] })).rejects.toMatchObject({
        reason: "bad_response",
      });
    }
  });

  it("HTTP 错误：http_error，状态码保留，错误信息里不含凭据（即使对方回显了它）", async () => {
    const body = { error: { message: `Authentication Fails, your key ${CREDENTIAL} is invalid` } };
    const error: unknown = await model(fakeFetch(401, body, []))
      .complete({ messages: [], tools: [] })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LlmError);
    expect((error as LlmError).reason).toBe("http_error");
    expect((error as LlmError).status).toBe(401);
    expect((error as LlmError).message).toContain("401");
    expect((error as LlmError).message).not.toContain(CREDENTIAL);
  });

  it("网络错误与中止：network / aborted", async () => {
    const failing: typeof fetch = () => Promise.reject(new TypeError("fetch failed"));
    await expect(model(failing).complete({ messages: [], tools: [] })).rejects.toMatchObject({ reason: "network" });

    const controller = new AbortController();
    controller.abort();
    const aborting: typeof fetch = () => Promise.reject(new DOMException("aborted", "AbortError"));
    await expect(
      model(aborting).complete({ messages: [], tools: [], signal: controller.signal }),
    ).rejects.toMatchObject({ reason: "aborted" });
  });
});

describe("OpenAiCompatibleChatModel：配置", () => {
  const ok = fakeFetch(200, TOOL_CALL_RESPONSE, []);

  it("https 可以；本机 http 可以；其他 http 拒绝", () => {
    expect(() => model(ok, "https://api.deepseek.com")).not.toThrow();
    expect(() => model(ok, "http://127.0.0.1:8000/v1")).not.toThrow();
    expect(() => model(ok, "http://localhost:8000")).not.toThrow();
    expect(() => model(ok, "http://10.0.0.5:8000")).toThrow(/https/);
  });

  it("带账号、查询串、非法 URL：拒绝", () => {
    expect(() => model(ok, "https://user:pw@api.deepseek.com")).toThrow(LlmError);
    expect(() => model(ok, "https://api.deepseek.com?x=1")).toThrow(LlmError);
    expect(() => model(ok, "not a url")).toThrow(LlmError);
  });

  it("模型名、凭据不合规：拒绝，错误里不含凭据", () => {
    expect(
      () => new OpenAiCompatibleChatModel({ baseUrl: "https://a.test", model: "bad model", credential: CREDENTIAL }),
    ).toThrow(/名称/);
    let message = "";
    try {
      new OpenAiCompatibleChatModel({ baseUrl: "https://a.test", model: "m", credential: `${CREDENTIAL} x` });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("凭据");
    expect(message).not.toContain(CREDENTIAL);
  });
});
