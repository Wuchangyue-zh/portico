/**
 * 机器人服务的业务编排：把已验签的平台事件变成一轮对话或一次确认执行。
 *
 * HTTP 层先回平台 200，再在后台调用 {@link BotService.dispatch}；这里的任何异常都被吞掉并记日志，
 * 绝不向上抛（后台任务抛错只会变成未处理的 rejection）。
 *
 * 身份链：内层 XML 的 FromUserName → 身份目录 → 工号与组 → 断言。查不到的员工只会收到"未开通"。
 * 确认执行时**重新查目录**：员工在卡片发出后被停用或换了工号，确认就作废。
 */
import { canonicalDigest } from "@portico/runtime";

import type { Agent, Caller, PendingWrite, WithheldResult } from "./agent.ts";
import { ConfirmationStore, ConfirmationStoreFullError, idempotencyKeyForCard } from "./confirmations.ts";
import type { IdentityDirectory } from "./directory.ts";
import type { ToolOutcome } from "./portico-client.ts";
import { CARD_KEY_CANCEL, CARD_KEY_CONFIRM, MAX_WECOM_TEXT_BYTES, newCardTaskId } from "./wecom/api.ts";
import type { ConfirmCard } from "./wecom/api.ts";
import type { InboundEvent } from "./wecom/callback.ts";

export interface Messenger {
  sendText(toUser: string, content: string): Promise<void>;
  sendConfirmCard(toUser: string, card: ConfirmCard): Promise<void>;
}

export type TurnRunner = Pick<Agent, "runTurn" | "executeConfirmed">;

export interface BotServiceOptions {
  readonly directory: IdentityDirectory;
  readonly agent: TurnRunner;
  readonly messenger: Messenger;
  readonly confirmations?: ConfirmationStore;
  readonly now?: () => number;
  readonly newTaskId?: () => string;
  readonly log?: (line: string) => void;
}

export const TEXT_NOT_ENROLLED = "你还没有开通 AI 业务助手，请联系管理员开通。";
export const TEXT_BUSY = "上一个问题还在处理，请稍等。";
export const TEXT_CANCELLED = "已取消，没有修改任何数据。";
export const TEXT_CONFIRM_GONE = "这个确认已经失效（超过 10 分钟、已经处理过，或服务重启过），请重新发起。";
export const TEXT_NOT_OWNER = "只有发起人本人可以确认这个操作。";
export const TEXT_IDENTITY_CHANGED = "你的账号信息已变更，这个确认作废，请重新发起。";
export const TEXT_INTERNAL = "处理失败了，请稍后再试。";
export const TEXT_TOO_MANY_PENDING = "待确认的操作太多，请稍后再试。";
export const TEXT_CONFIRM_TOO_LONG =
  "这次要修改的内容太长，没法在一条消息里完整显示给你核对，所以没有发起确认。请把内容拆小一点再试。";
export const WITHHELD_PREFIX = "【受限数据，未经过 AI】";
/** 一条受限结果最多拆成几条消息发给员工。 */
export const MAX_WITHHELD_MESSAGES = 5;

const DEDUPE_TTL_MS = 10 * 60_000;
const DEDUPE_MAX = 10_000;

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * 校验码：操作名 + 完整参数的摘要前 8 位。同时出现在完整摘要消息和卡片上，
 * 员工据此确认"这张卡片就是上面那条消息说的操作"。参数里有超出安全范围的整数时返回 null。
 */
export function confirmationCode(write: PendingWrite): string | null {
  try {
    return canonicalDigest({ tool: write.toolName, args: write.args }).slice(0, 8).toUpperCase();
  } catch {
    return null;
  }
}

/** 发给员工核对的完整内容：不截断（第 10 轮复核 R10-01）。 */
export function confirmationText(write: PendingWrite, code: string): string {
  return `${write.summary}\n校验码：${code}\n请核对以上内容，再点下面卡片上的"确认执行"。点确认之前不会执行。`;
}

/**
 * 卡片只放按钮、操作名和校验码。参数全文在上一条文本消息里：
 * 卡片的字段有字数上限，放参数就会被截断，员工确认的就不是将要执行的内容了。
 */
function cardFor(taskId: string, write: PendingWrite, code: string): ConfirmCard {
  return {
    taskId,
    title: "请确认：这一步会修改数据",
    description: "完整内容见上一条消息",
    fields: [
      { key: "操作", value: write.toolName },
      { key: "校验码", value: code },
    ],
  };
}

/** 按 UTF-8 字节切块，不切断字符。 */
export function chunkUtf8(text: string, maxBytes: number): string[] {
  const chunks: string[] = [];
  let current = "";
  let used = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, "utf8");
    if (used + size > maxBytes && current !== "") {
      chunks.push(current);
      current = "";
      used = 0;
    }
    current += char;
    used += size;
  }
  if (current !== "") {
    chunks.push(current);
  }
  return chunks;
}

/** 受限结果给员工看的文本：只取 result 部分，排版成 JSON。 */
function withheldText(item: WithheldResult): string {
  let body = item.text;
  try {
    const payload = asRecord(JSON.parse(item.text));
    if (payload !== null && Object.hasOwn(payload, "result")) {
      body = JSON.stringify(payload["result"], null, 2);
    }
  } catch {
    body = item.text;
  }
  return `${WITHHELD_PREFIX}${item.toolName} 的结果：\n${body}`;
}

/** 把写操作的结果翻成给员工看的一句话。 */
export function describeOutcome(toolName: string, outcome: ToolOutcome): string {
  let payload: Record<string, unknown> | null = null;
  try {
    payload = asRecord(JSON.parse(outcome.text));
  } catch {
    payload = null;
  }
  if (outcome.status === "succeeded") {
    const result = payload?.["result"];
    const detail = result === undefined ? "" : `\n结果：${clip(JSON.stringify(result), 500)}`;
    return `已执行完成（${toolName}）。${detail}`;
  }
  const message = asRecord(payload?.["error"])?.["message"];
  const reason = typeof message === "string" ? `：${clip(message, 200)}` : "";
  return `执行失败（${outcome.errorCode ?? "未知错误"}）${reason}`;
}

export class BotService {
  readonly #directory: IdentityDirectory;
  readonly #agent: TurnRunner;
  readonly #messenger: Messenger;
  readonly #confirmations: ConfirmationStore;
  readonly #now: () => number;
  readonly #newTaskId: () => string;
  readonly #log: (line: string) => void;
  readonly #busy = new Set<string>();
  readonly #seenMessages = new Map<string, number>();

  constructor(options: BotServiceOptions) {
    this.#directory = options.directory;
    this.#agent = options.agent;
    this.#messenger = options.messenger;
    this.#confirmations = options.confirmations ?? new ConfirmationStore();
    this.#now = options.now ?? Date.now;
    this.#newTaskId = options.newTaskId ?? newCardTaskId;
    this.#log = options.log ?? ((): void => undefined);
  }

  /** 处理一个事件。永不抛错。 */
  async dispatch(event: InboundEvent): Promise<void> {
    try {
      switch (event.kind) {
        case "text":
          await this.#onText(event.fromUser, event.content, event.msgId);
          return;
        case "card_click":
          await this.#onCardClick(event.fromUser, event.taskId, event.eventKey);
          return;
        case "ignored":
          this.#emit({ event: "bot.ignored", reason: event.reason });
          return;
      }
    } catch (error) {
      this.#emit({ event: "bot.error", error: error instanceof Error ? error.name : "unknown" });
      if (event.kind !== "ignored") {
        await this.#reply(event.fromUser, TEXT_INTERNAL);
      }
    }
  }

  async #onText(fromUser: string, content: string, msgId: string): Promise<void> {
    // 平台在没按时收到 200 时会重推同一条消息
    if (this.#isDuplicate(msgId)) {
      this.#emit({ event: "bot.duplicate_message" });
      return;
    }
    const caller = await this.#resolve(fromUser);
    if (caller === null) {
      await this.#reply(fromUser, TEXT_NOT_ENROLLED);
      return;
    }
    const busyKey = `wecom:${fromUser}`;
    if (this.#busy.has(busyKey)) {
      await this.#reply(fromUser, TEXT_BUSY);
      return;
    }
    this.#busy.add(busyKey);
    try {
      const result = await this.#agent.runTurn(caller, content);
      // 受限结果先发：它们没经过模型，模型的回答里只会说"已单独发送"
      await this.#deliverWithheld(fromUser, result.withheld ?? []);
      if (result.kind !== "confirm") {
        await this.#reply(fromUser, result.text);
        return;
      }
      const code = confirmationCode(result.pending);
      const summary = code === null ? null : confirmationText(result.pending, code);
      if (code === null || summary === null || Buffer.byteLength(summary, "utf8") > MAX_WECOM_TEXT_BYTES) {
        // 放不进一条消息就不发起确认：截断后让员工确认，等于让他确认看不全的东西
        this.#emit({ event: "bot.confirm_too_long", tool: result.pending.toolName });
        await this.#reply(fromUser, TEXT_CONFIRM_TOO_LONG);
        return;
      }
      const taskId = this.#newTaskId();
      try {
        this.#confirmations.add(
          {
            taskId,
            platform: "wecom",
            platformUserId: fromUser,
            subjectId: caller.entry.subjectId,
            write: result.pending,
          },
          this.#now(),
        );
      } catch (error) {
        if (error instanceof ConfirmationStoreFullError) {
          await this.#reply(fromUser, TEXT_TOO_MANY_PENDING);
          return;
        }
        throw error;
      }
      // 先发完整内容，再发卡片。完整内容发不出去就不发卡片（抛错 → 回复"处理失败"）
      await this.#messenger.sendText(fromUser, summary);
      await this.#messenger.sendConfirmCard(fromUser, cardFor(taskId, result.pending, code));
      this.#emit({ event: "bot.confirm_sent", tool: result.pending.toolName });
    } finally {
      this.#busy.delete(busyKey);
    }
  }

  async #onCardClick(fromUser: string, taskId: string, eventKey: string): Promise<void> {
    if (eventKey !== CARD_KEY_CONFIRM && eventKey !== CARD_KEY_CANCEL) {
      this.#emit({ event: "bot.card_unknown_key" });
      return;
    }
    const claim = this.#confirmations.claim(taskId, { platform: "wecom", platformUserId: fromUser }, this.#now());
    if (!claim.ok) {
      this.#emit({ event: "bot.confirm_rejected", reason: claim.reason });
      await this.#reply(fromUser, claim.reason === "not_owner" ? TEXT_NOT_OWNER : TEXT_CONFIRM_GONE);
      return;
    }
    const { confirmation } = claim;
    if (eventKey === CARD_KEY_CANCEL) {
      this.#emit({ event: "bot.confirm_cancelled", tool: confirmation.write.toolName });
      await this.#reply(fromUser, TEXT_CANCELLED);
      return;
    }

    const caller = await this.#resolve(fromUser);
    if (caller === null) {
      await this.#reply(fromUser, TEXT_NOT_ENROLLED);
      return;
    }
    if (caller.entry.subjectId !== confirmation.subjectId) {
      this.#emit({ event: "bot.confirm_rejected", reason: "identity_changed" });
      await this.#reply(fromUser, TEXT_IDENTITY_CHANGED);
      return;
    }

    const outcome = await this.#agent.executeConfirmed(
      caller,
      confirmation.write,
      idempotencyKeyForCard(confirmation.taskId),
    );
    await this.#reply(fromUser, describeOutcome(confirmation.write.toolName, outcome));
  }

  async #deliverWithheld(toUser: string, withheld: readonly WithheldResult[]): Promise<void> {
    for (const item of withheld) {
      const chunks = chunkUtf8(withheldText(item), MAX_WECOM_TEXT_BYTES - 160);
      const shown = chunks.slice(0, MAX_WITHHELD_MESSAGES);
      for (const [index, chunk] of shown.entries()) {
        const last = index === shown.length - 1 && chunks.length > shown.length;
        await this.#reply(toUser, last ? `${chunk}\n（结果过长，只显示了前面部分，请到原系统查看完整结果）` : chunk);
      }
      this.#emit({ event: "bot.withheld_delivered", tool: item.toolName, messages: shown.length });
    }
  }

  async #resolve(fromUser: string): Promise<Caller | null> {
    const entry = await this.#directory.lookup("wecom", fromUser);
    if (entry === null) {
      this.#emit({ event: "bot.not_enrolled" });
      return null;
    }
    return { platform: "wecom", platformUserId: fromUser, entry };
  }

  async #reply(toUser: string, text: string): Promise<void> {
    try {
      await this.#messenger.sendText(toUser, text);
    } catch (error) {
      this.#emit({ event: "bot.send_failed", error: error instanceof Error ? error.name : "unknown" });
    }
  }

  #isDuplicate(msgId: string): boolean {
    const now = this.#now();
    for (const [id, expiresAt] of this.#seenMessages) {
      if (expiresAt > now) {
        break;
      }
      this.#seenMessages.delete(id);
    }
    if (this.#seenMessages.has(msgId)) {
      return true;
    }
    if (this.#seenMessages.size >= DEDUPE_MAX) {
      const oldest = this.#seenMessages.keys().next();
      if (oldest.done !== true) {
        this.#seenMessages.delete(oldest.value);
      }
    }
    this.#seenMessages.set(msgId, now + DEDUPE_TTL_MS);
    return false;
  }

  #emit(event: Record<string, unknown>): void {
    try {
      this.#log(JSON.stringify(event));
    } catch {
      // 日志不能拖垮服务
    }
  }
}
