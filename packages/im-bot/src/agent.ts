/**
 * 一轮对话：签断言 → 连 Portico → 大模型工具调用循环（认证设计 §10.1 / §10.6 / §10.9）。
 *
 * 安全约束：
 *   - 身份只来自 {@link Caller}（平台验过签的发送人 + 身份目录查到的工号），大模型看不到断言；
 *   - **写操作不由模型触发执行**：模型一旦选了写工具，本轮立刻停下，返回待确认的操作。
 *     确认内容由代码根据参数生成，不用模型写的文字——员工看到的就是将要执行的；
 *     员工确认后调用 {@link Agent.executeConfirmed}，幂等键由机器人生成，模型给的一律丢掉；
 *   - 每轮最多 {@link MAX_TOOL_CALLS_PER_TURN} 次工具调用、{@link TURN_DEADLINE_MS} 毫秒；
 *   - 工具结果截断后再回填，避免一次查询把上下文撑爆；
 *   - 日志只记工具名、状态、错误码和 token 用量，不记员工的问题、模型的回答和数据。
 */
import { IDEMPOTENCY_KEY_PARAM, isValidIdempotencyKey } from "@portico/runtime";

import type { AssertionSigner, AssertionSubject, SourcePlatform } from "./assertion-signer.ts";
import { AssertionSignerError } from "./assertion-signer.ts";
import type { DirectoryEntry } from "./directory.ts";
import type { ChatMessage, ChatModel, ToolCall, ToolDefinition } from "./llm.ts";
import { LlmError } from "./llm.ts";
import { MODEL_VISIBLE_CLASSIFICATIONS } from "./portico-client.ts";
import type { PorticoConnector, PorticoSession, PorticoTool, ToolOutcome } from "./portico-client.ts";

export const MAX_TOOL_CALLS_PER_TURN = 5;
export const TURN_DEADLINE_MS = 60_000;
export const MAX_TOOL_RESULT_CHARS = 16_000;
export const MAX_ANSWER_CHARS = 4_000;
export const MAX_QUESTION_CHARS = 2_000;

export interface Caller {
  readonly platform: SourcePlatform;
  /** 平台上的原始账号（已验签）。 */
  readonly platformUserId: string;
  /** 身份目录查到的员工信息。查不到的员工根本不该走到这里。 */
  readonly entry: DirectoryEntry;
}

export interface PendingWrite {
  readonly toolName: string;
  /** 不含幂等键。 */
  readonly args: Readonly<Record<string, unknown>>;
  /** 给员工看的确认内容，由代码生成。 */
  readonly summary: string;
}

/**
 * 没有交给大模型的工具结果（restricted 数据，第 10 轮复核 R10-02）。
 * 由机器人原样发给员工，不经过模型。
 */
export interface WithheldResult {
  readonly toolName: string;
  /** Portico 返回的原始文本（JSON）。 */
  readonly text: string;
}

/** 模型在 restricted 结果的位置看到的内容。 */
export const WITHHELD_TOOL_CONTENT = JSON.stringify({
  status: "succeeded",
  withheld: true,
  message:
    "这次结果属于受限数据，已由系统直接发给员工，你看不到内容。不要猜测或编造结果，只需告诉员工结果已经单独发送。",
});

export type TurnResult = (
  | { readonly kind: "answer"; readonly text: string; readonly toolCalls: number }
  | { readonly kind: "confirm"; readonly pending: PendingWrite; readonly text: string; readonly toolCalls: number }
  | { readonly kind: "limit"; readonly reason: "too_many_calls" | "timeout"; readonly text: string; readonly toolCalls: number }
  | { readonly kind: "failed"; readonly reason: string; readonly text: string; readonly toolCalls: number }
) & {
  /** 这一轮里没交给模型、需要直接发给员工的结果。没有时不出现。 */
  readonly withheld?: readonly WithheldResult[];
};

export interface AgentOptions {
  readonly signer: AssertionSigner;
  readonly connector: PorticoConnector;
  readonly model: ChatModel;
  readonly now?: () => Date;
  /** 一行一个 JSON。缺省不输出。 */
  readonly log?: (line: string) => void;
  readonly maxToolCalls?: number;
  readonly deadlineMs?: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…（已截断）`;
}

/** 北京时间的日期，YYYY-MM-DD。模型要靠它理解"上个月""本周"。 */
function shanghaiDate(now: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

function systemPrompt(today: string): string {
  return [
    "你是企业内部的业务助手，通过工具查询和办理业务。必须遵守：",
    "1. 需要业务数据时必须调用工具，不要编造数据，也不要猜测工具没返回的内容。",
    "2. 工具返回的数据已经按当前员工的权限过滤过。不要尝试通过修改参数扩大可见范围。",
    "3. 工具返回 FORBIDDEN 时，如实告诉员工没有权限，不要换参数重试绕过。",
    "4. 员工要修改数据时，直接调用对应的写工具，不要先用文字向员工确认、也不要复述参数让员工回复。" +
      "系统会把完整内容展示给员工，由员工在系统里确认或取消，你不需要也无法代为确认。",
    "5. 每次对话都是独立的一轮，你看不到之前的对话。员工这一轮的话不完整时（例如只说\"确认\"\"华北呢\"），" +
      "请员工把完整的需求再说一遍。",
    "6. 回答用简体中文，简洁，金额保留原始单位。",
    `今天是 ${today}（北京时间）。`,
  ].join("\n");
}

/** 模型看到的参数结构：去掉幂等键（它由机器人在员工确认后生成）。 */
function modelParameters(tool: PorticoTool): Record<string, unknown> {
  const schema: Record<string, unknown> = structuredClone(tool.inputSchema);
  const properties = asRecord(schema["properties"]);
  if (properties !== null) {
    schema["properties"] = Object.fromEntries(
      Object.entries(properties).filter(([key]) => key !== IDEMPOTENCY_KEY_PARAM),
    );
  }
  const required: unknown = schema["required"];
  if (Array.isArray(required)) {
    schema["required"] = required.filter((name: unknown) => name !== IDEMPOTENCY_KEY_PARAM);
  }
  return schema;
}

function withoutIdempotencyKey(args: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(args).filter(([key]) => key !== IDEMPOTENCY_KEY_PARAM));
}

/** 模型给的参数：必须是 JSON 对象。空串按"没有参数"处理。 */
function parseArguments(text: string): Record<string, unknown> | null {
  if (text.trim() === "") {
    return {};
  }
  try {
    return asRecord(JSON.parse(text));
  } catch {
    return null;
  }
}

function toolError(call: ToolCall, message: string): ChatMessage {
  return {
    role: "tool",
    toolCallId: call.id,
    content: JSON.stringify({ status: "failed", error: { code: "BOT_REJECTED", message } }),
  };
}

function summarize(tool: PorticoTool, args: Readonly<Record<string, unknown>>): string {
  const lines = Object.keys(args)
    .sort()
    // 不截断：员工确认的必须就是将要执行的完整参数（第 10 轮复核 R10-01）。
    // 放不进一条消息时由机器人拒绝发起确认，而不是截断后继续。
    .map((key) => `- ${key}：${JSON.stringify(args[key])}`);
  return [
    "这一步会修改数据，需要你确认后才执行：",
    `操作：${tool.name}（${clip(tool.description, 60)}）`,
    ...(lines.length > 0 ? lines : ["- （无参数）"]),
  ].join("\n");
}

function subjectOf(caller: Caller): AssertionSubject {
  const { entry } = caller;
  return {
    subjectId: entry.subjectId,
    ...(entry.displayName === undefined ? {} : { displayName: entry.displayName }),
    groups: entry.groups,
    srcPlatform: caller.platform,
    srcUserId: caller.platformUserId,
  };
}

const TEXT_TOO_MANY_CALLS = "这个问题需要的查询步骤太多，我先停在这里。可以把问题拆小一点再问。";
const TEXT_TIMEOUT = "处理超时了，请稍后再试。";

export class Agent {
  readonly #signer: AssertionSigner;
  readonly #connector: PorticoConnector;
  readonly #model: ChatModel;
  readonly #now: () => Date;
  readonly #log: (line: string) => void;
  readonly #maxToolCalls: number;
  readonly #deadlineMs: number;

  constructor(options: AgentOptions) {
    this.#signer = options.signer;
    this.#connector = options.connector;
    this.#model = options.model;
    this.#now = options.now ?? ((): Date => new Date());
    this.#log = options.log ?? ((): void => undefined);
    this.#maxToolCalls = options.maxToolCalls ?? MAX_TOOL_CALLS_PER_TURN;
    this.#deadlineMs = options.deadlineMs ?? TURN_DEADLINE_MS;
  }

  async runTurn(caller: Caller, question: string): Promise<TurnResult> {
    const withheld: WithheldResult[] = [];
    const result = await this.#turn(caller, question, withheld);
    return withheld.length === 0 ? result : { ...result, withheld };
  }

  async #turn(caller: Caller, question: string, withheld: WithheldResult[]): Promise<TurnResult> {
    const text = question.trim();
    if (text === "") {
      return { kind: "failed", reason: "empty", text: "请告诉我要办理的事情。", toolCalls: 0 };
    }

    const deadline = AbortSignal.timeout(this.#deadlineMs);
    let calls = 0;
    let session: PorticoSession | undefined;
    try {
      const assertion = await this.#signer.sign(subjectOf(caller), this.#now().getTime());
      session = await this.#connector.open(assertion);
      const tools = await session.listTools();
      const byName = new Map(tools.map((tool) => [tool.name, tool]));
      const definitions: ToolDefinition[] = tools.map((tool) => ({
        name: tool.name,
        description: clip(tool.description, 1024),
        parameters: modelParameters(tool),
      }));
      const messages: ChatMessage[] = [
        { role: "system", content: systemPrompt(shanghaiDate(this.#now())) },
        { role: "user", content: clip(text, MAX_QUESTION_CHARS) },
      ];

      for (;;) {
        const completion = await this.#model.complete({ messages, tools: definitions, signal: deadline });
        this.#emit({
          event: "llm.completion",
          finish_reason: completion.finishReason,
          tool_calls: completion.toolCalls.length,
          prompt_tokens: completion.usage?.promptTokens ?? null,
          completion_tokens: completion.usage?.completionTokens ?? null,
        });

        if (completion.toolCalls.length === 0) {
          const answer = (completion.content ?? "").trim();
          return {
            kind: "answer",
            text: answer === "" ? "没有得到回答，请换个说法再试一次。" : clip(answer, MAX_ANSWER_CHARS),
            toolCalls: calls,
          };
        }

        messages.push({ role: "assistant", content: completion.content, toolCalls: completion.toolCalls });

        for (const call of completion.toolCalls) {
          if (calls >= this.#maxToolCalls) {
            this.#emit({ event: "turn.limit", reason: "too_many_calls", tool_calls: calls });
            return { kind: "limit", reason: "too_many_calls", text: TEXT_TOO_MANY_CALLS, toolCalls: calls };
          }
          calls += 1;

          const tool = byName.get(call.name);
          if (tool === undefined) {
            messages.push(toolError(call, `未知工具：${call.name}`));
            continue;
          }
          const args = parseArguments(call.arguments);
          if (args === null) {
            messages.push(toolError(call, "arguments 不是合法的 JSON 对象"));
            continue;
          }

          if (tool.isWrite) {
            const pendingArgs = withoutIdempotencyKey(args);
            const pending: PendingWrite = {
              toolName: tool.name,
              args: pendingArgs,
              summary: summarize(tool, pendingArgs),
            };
            this.#emit({ event: "tool.pending_confirmation", tool: tool.name });
            return { kind: "confirm", pending, text: pending.summary, toolCalls: calls };
          }

          const outcome = await session.callTool(tool.name, args, { signal: deadline });
          // 成功结果按密级决定能不能给模型看；失败结果只有错误码与说明，不含业务数据
          const visible =
            outcome.status !== "succeeded" ||
            MODEL_VISIBLE_CLASSIFICATIONS.has(outcome.classification ?? "restricted");
          if (!visible) {
            withheld.push({ toolName: tool.name, text: outcome.text });
          }
          this.#emit({
            event: "tool.call",
            tool: tool.name,
            status: outcome.status,
            error_code: outcome.errorCode ?? null,
            withheld: !visible,
          });
          messages.push({
            role: "tool",
            toolCallId: call.id,
            content: visible ? clip(outcome.text, MAX_TOOL_RESULT_CHARS) : WITHHELD_TOOL_CONTENT,
          });
        }
      }
    } catch (error) {
      if (deadline.aborted) {
        this.#emit({ event: "turn.limit", reason: "timeout", tool_calls: calls });
        return { kind: "limit", reason: "timeout", text: TEXT_TIMEOUT, toolCalls: calls };
      }
      if (error instanceof LlmError) {
        this.#emit({ event: "turn.failed", reason: `llm:${error.reason}`, status: error.status });
        return { kind: "failed", reason: "llm_error", text: "AI 服务暂时不可用，请稍后再试。", toolCalls: calls };
      }
      if (error instanceof AssertionSignerError) {
        this.#emit({ event: "turn.failed", reason: "identity" });
        return {
          kind: "failed",
          reason: "identity",
          text: "你的账号信息不完整，暂时无法使用，请联系管理员。",
          toolCalls: calls,
        };
      }
      this.#emit({ event: "turn.failed", reason: error instanceof Error ? error.name : "unknown" });
      return { kind: "failed", reason: "internal", text: "处理失败了，请稍后再试。", toolCalls: calls };
    } finally {
      if (session !== undefined) {
        await session.close().catch(() => undefined);
      }
    }
  }

  /**
   * 员工确认后执行写操作。重新签一个断言（确认可能发生在几分钟之后），
   * 幂等键由调用方生成：同一次确认重复点击，用同一个键，Portico 只执行一次。
   */
  async executeConfirmed(caller: Caller, pending: PendingWrite, idempotencyKey: string): Promise<ToolOutcome> {
    if (!isValidIdempotencyKey(idempotencyKey)) {
      throw new Error("幂等键不合规");
    }
    const assertion = await this.#signer.sign(subjectOf(caller), this.#now().getTime());
    const session = await this.#connector.open(assertion);
    try {
      const outcome = await session.callTool(
        pending.toolName,
        { ...withoutIdempotencyKey(pending.args), [IDEMPOTENCY_KEY_PARAM]: idempotencyKey },
        { signal: AbortSignal.timeout(this.#deadlineMs) },
      );
      this.#emit({
        event: "tool.confirmed_call",
        tool: pending.toolName,
        status: outcome.status,
        error_code: outcome.errorCode ?? null,
      });
      return outcome;
    } finally {
      await session.close().catch(() => undefined);
    }
  }

  #emit(event: Record<string, unknown>): void {
    try {
      this.#log(JSON.stringify(event));
    } catch {
      // 日志永远不能拖垮对话
    }
  }
}
