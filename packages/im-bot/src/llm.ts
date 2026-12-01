/**
 * 大模型客户端：OpenAI 兼容的 chat completions + tools（认证设计 §10.9）。
 *
 * 只依赖这一层抽象：换 DeepSeek、千问或内网 vLLM 只改 base_url / model。
 * 不引 openai SDK，直接用 fetch——少一个依赖，测试时注入假的 fetch。
 *
 * 已实测确认（§11.6）：deepseek-flash 不开 thinking 也会返回 `reasoning_content`。
 * 这里的 {@link ChatCompletion} 根本不带这个字段，所以它既不会被回填进下一轮请求，
 * 也不会被写日志或发给员工——不是"记得删掉"，而是类型上就没有它。
 */

export interface ToolCall {
  readonly id: string;
  readonly name: string;
  /** 模型给的参数，JSON 字符串（未解析）。 */
  readonly arguments: string;
}

export type ChatMessage =
  | { readonly role: "system" | "user"; readonly content: string }
  | { readonly role: "assistant"; readonly content: string | null; readonly toolCalls: readonly ToolCall[] }
  | { readonly role: "tool"; readonly toolCallId: string; readonly content: string };

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
}

export interface ChatUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
}

export interface ChatCompletion {
  readonly content: string | null;
  readonly toolCalls: readonly ToolCall[];
  readonly finishReason: string;
  readonly usage: ChatUsage | null;
}

export interface ChatRequest {
  readonly messages: readonly ChatMessage[];
  readonly tools: readonly ToolDefinition[];
  readonly signal?: AbortSignal;
}

export interface ChatModel {
  complete(request: ChatRequest): Promise<ChatCompletion>;
}

export class LlmError extends Error {
  /** 只用于日志的原因类别。 */
  readonly reason: string;
  readonly status: number | null;

  constructor(reason: string, message: string, status: number | null = null) {
    super(message);
    this.name = "LlmError";
    this.reason = reason;
    this.status = status;
  }
}

export const DEFAULT_LLM_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_CHARS = 1_000_000;
const MAX_ARGUMENTS_CHARS = 64 * 1024;
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const MODEL_NAME = /^[A-Za-z0-9._:/-]{1,128}$/;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export interface OpenAiCompatibleOptions {
  /** 例如 https://api.deepseek.com。只允许 https；本机地址才允许 http。 */
  readonly baseUrl: string;
  readonly model: string;
  /** 接口凭据。只用于请求头，绝不出现在错误信息与日志里。 */
  readonly credential: string;
  readonly timeoutMs?: number;
  /** 测试注入。 */
  readonly fetch?: typeof fetch;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function toWire(message: ChatMessage): Record<string, unknown> {
  switch (message.role) {
    case "system":
    case "user":
      return { role: message.role, content: message.content };
    case "assistant":
      return {
        role: "assistant",
        content: message.content,
        ...(message.toolCalls.length > 0
          ? {
              tool_calls: message.toolCalls.map((call) => ({
                id: call.id,
                type: "function",
                function: { name: call.name, arguments: call.arguments },
              })),
            }
          : {}),
      };
    case "tool":
      return { role: "tool", tool_call_id: message.toolCallId, content: message.content };
  }
}

function badResponse(what: string): LlmError {
  return new LlmError("bad_response", `大模型响应格式不符合预期：${what}`, 200);
}

function parseToolCall(raw: unknown): ToolCall {
  const call = asRecord(raw);
  if (call === null) {
    throw badResponse("tool_calls 的元素不是对象");
  }
  const id = call["id"];
  if (typeof id !== "string" || id === "" || id.length > 128) {
    throw badResponse("tool_call 缺少 id");
  }
  const type = call["type"];
  if (type !== undefined && type !== "function") {
    throw badResponse("tool_call 的 type 不是 function");
  }
  const fn = asRecord(call["function"]);
  if (fn === null) {
    throw badResponse("tool_call 缺少 function");
  }
  const name = fn["name"];
  if (typeof name !== "string" || !TOOL_NAME.test(name)) {
    throw badResponse("tool_call 的函数名不合规");
  }
  const args = fn["arguments"];
  if (typeof args !== "string" || args.length > MAX_ARGUMENTS_CHARS) {
    throw badResponse("tool_call 的 arguments 必须是 JSON 字符串");
  }
  return { id, name, arguments: args };
}

function parseUsage(raw: unknown): ChatUsage | null {
  const usage = asRecord(raw);
  if (usage === null) {
    return null;
  }
  const prompt = usage["prompt_tokens"];
  const completion = usage["completion_tokens"];
  if (typeof prompt !== "number" || typeof completion !== "number") {
    return null;
  }
  return { promptTokens: prompt, completionTokens: completion };
}

export class OpenAiCompatibleChatModel implements ChatModel {
  readonly #url: string;
  readonly #model: string;
  readonly #credential: string;
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;

  constructor(options: OpenAiCompatibleOptions) {
    let url: URL;
    try {
      url = new URL(options.baseUrl);
    } catch {
      throw new LlmError("bad_config", "大模型 base_url 不是合法的 URL");
    }
    const local = LOCAL_HOSTS.has(url.hostname);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
      throw new LlmError("bad_config", "大模型 base_url 必须是 https（只有本机地址允许 http）");
    }
    if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
      throw new LlmError("bad_config", "大模型 base_url 不能带账号、查询串或片段");
    }
    if (!MODEL_NAME.test(options.model)) {
      throw new LlmError("bad_config", "大模型名称不合规");
    }
    if (options.credential === "" || /\s/.test(options.credential) || options.credential.length > 512) {
      throw new LlmError("bad_config", "大模型接口凭据为空或格式不对");
    }
    const timeoutMs = options.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000) {
      throw new LlmError("bad_config", "大模型请求超时必须是 1–300000 毫秒");
    }

    this.#url = `${url.href.replace(/\/+$/, "")}/chat/completions`;
    this.#model = options.model;
    this.#credential = options.credential;
    this.#timeoutMs = timeoutMs;
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
  }

  async complete(request: ChatRequest): Promise<ChatCompletion> {
    const signals: AbortSignal[] = [AbortSignal.timeout(this.#timeoutMs)];
    if (request.signal !== undefined) {
      signals.push(request.signal);
    }

    const body: Record<string, unknown> = {
      model: this.#model,
      messages: request.messages.map(toWire),
      stream: false,
      temperature: 0,
    };
    if (request.tools.length > 0) {
      body["tools"] = request.tools.map((tool) => ({
        type: "function",
        function: { name: tool.name, description: tool.description, parameters: tool.parameters },
      }));
      body["tool_choice"] = "auto";
    }

    let response: Response;
    try {
      response = await this.#fetch(this.#url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.#credential}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.any(signals),
      });
    } catch {
      const aborted = signals.some((signal) => signal.aborted);
      throw new LlmError(
        aborted ? "aborted" : "network",
        aborted ? "大模型请求超时或被中止" : "无法连接大模型接口",
      );
    }

    let text: string;
    try {
      text = await response.text();
    } catch {
      throw new LlmError("network", "读取大模型响应失败", response.status);
    }

    if (response.status !== 200) {
      throw new LlmError(
        "http_error",
        `大模型接口返回 HTTP ${String(response.status)}${this.#errorDetail(text)}`,
        response.status,
      );
    }
    if (text.length > MAX_RESPONSE_CHARS) {
      throw badResponse("响应过大");
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw badResponse("不是 JSON");
    }
    const root = asRecord(parsed);
    const choices = root?.["choices"];
    const first = Array.isArray(choices) ? asRecord(choices[0]) : null;
    const message = asRecord(first?.["message"]);
    if (root === null || first === null || message === null) {
      throw badResponse("缺少 choices[0].message");
    }

    const content = message["content"];
    if (content !== undefined && content !== null && typeof content !== "string") {
      throw badResponse("content 不是字符串");
    }
    const rawCalls = message["tool_calls"];
    if (rawCalls !== undefined && rawCalls !== null && !Array.isArray(rawCalls)) {
      throw badResponse("tool_calls 不是数组");
    }
    const toolCalls = Array.isArray(rawCalls) ? rawCalls.map((raw: unknown) => parseToolCall(raw)) : [];

    const finishReason = first["finish_reason"];
    return {
      content: typeof content === "string" ? content : null,
      toolCalls,
      finishReason: typeof finishReason === "string" ? finishReason : "unknown",
      usage: parseUsage(root["usage"]),
    };
  }

  /** 错误响应里的 message：截短，并抹掉可能被回显的凭据。 */
  #errorDetail(text: string): string {
    let detail = "";
    try {
      const parsed: unknown = JSON.parse(text);
      const error = asRecord(asRecord(parsed)?.["error"]);
      const message = error?.["message"];
      if (typeof message === "string") {
        detail = message.slice(0, 200);
      }
    } catch {
      detail = "";
    }
    detail = detail.split(this.#credential).join("***");
    return detail === "" ? "" : `：${detail}`;
  }
}
