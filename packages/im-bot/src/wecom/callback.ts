/**
 * 企业微信回调的入口逻辑（不含 HTTP 框架）：验签 → 防重放 → 解密 → 解析 → 收窄成事件。
 *
 * 两种请求：
 *   - GET：配置回调地址时的 URL 验证。验签后解密 echostr，原样返回明文；
 *   - POST：消息与事件。验签后解密 Encrypt，解析出发送人和内容。
 *
 * 顺序是硬性的：**先验签，再记重放，最后才解密**。验签不过的请求不消耗重放缓存，
 * 也接触不到解密路径（不给填充预言机任何机会）。
 *
 * 发送人取自**解密后的内层 XML** 的 FromUserName：外层没有签名保护的字段一律不信。
 * 机器人服务之后用它查工号、签断言——这里就是"身份由平台绑定"的起点。
 */
import { WecomCryptoError, computeSignature, decryptMessage, signatureMatches } from "./crypto.ts";
import { WecomXmlError, parseFlatXml } from "./xml.ts";

/** 回调时间戳与本机时钟的最大偏差。超出即视为重放或时钟故障。 */
export const MAX_CLOCK_SKEW_SECONDS = 300;

/** 文本消息长度上限（企业微信单条文本远小于此）。 */
export const MAX_TEXT_LENGTH = 2048;

const TIMESTAMP = /^\d{1,12}$/;
const NONCE = /^[A-Za-z0-9]{1,64}$/;
const USER_ID = /^[A-Za-z0-9._@-]{1,64}$/;
const MSG_ID = /^\d{1,32}$/;
const AGENT_ID = /^\d{1,16}$/;
const SHORT_TEXT = /^[\x21-\x7e]{1,128}$/;

export interface WecomCallbackConfig {
  /** 企业 ID，也是解密时的 receiveid。 */
  readonly corpId: string;
  /** 自建应用的 AgentId：只处理发给这个应用的消息。 */
  readonly agentId: string;
  /** 回调配置里的 Token（只用于签名，不是访问令牌）。 */
  readonly callbackToken: string;
  /** 由 EncodingAESKey 解出的 32 字节密钥。 */
  readonly aesKey: Buffer;
}

export interface CallbackQuery {
  readonly msg_signature?: string | undefined;
  readonly timestamp?: string | undefined;
  readonly nonce?: string | undefined;
  readonly echostr?: string | undefined;
}

export type InboundEvent =
  | {
      readonly kind: "text";
      readonly fromUser: string;
      readonly content: string;
      readonly msgId: string;
      readonly createTime: number;
    }
  | {
      readonly kind: "card_click";
      readonly fromUser: string;
      readonly eventKey: string;
      readonly taskId: string;
      readonly createTime: number;
    }
  | { readonly kind: "ignored"; readonly reason: string };

export class WecomCallbackError extends Error {
  /** 只用于日志的原因类别。对外一律同一个拒绝。 */
  readonly reason: string;

  constructor(reason: string, message = "回调校验失败") {
    super(message);
    this.name = "WecomCallbackError";
    this.reason = reason;
  }
}

/**
 * 防重放：记住最近见过的签名。
 *
 * 满了就拒绝（fail-closed），**不**淘汰尚未过期的条目——淘汰意味着时间窗内的旧请求
 * 可以再放一次。能填满它的只有持有合法签名的请求，量级受平台推送频率约束。
 */
export class ReplayCache {
  readonly #ttlMs: number;
  readonly #maxEntries: number;
  readonly #entries = new Map<string, number>();

  constructor(options: { readonly ttlMs?: number; readonly maxEntries?: number } = {}) {
    this.#ttlMs = options.ttlMs ?? 2 * MAX_CLOCK_SKEW_SECONDS * 1000;
    this.#maxEntries = options.maxEntries ?? 10_000;
  }

  /** 第一次见到返回 false 并记下；见过返回 true。缓存满时抛错。 */
  seen(key: string, nowMs: number): boolean {
    for (const [entry, expiresAt] of this.#entries) {
      // Map 按插入顺序迭代，过期的都在前面
      if (expiresAt > nowMs) {
        break;
      }
      this.#entries.delete(entry);
    }
    const expiresAt = this.#entries.get(key);
    if (expiresAt !== undefined && expiresAt > nowMs) {
      return true;
    }
    if (this.#entries.size >= this.#maxEntries) {
      throw new WecomCallbackError("replay_cache_full");
    }
    this.#entries.set(key, nowMs + this.#ttlMs);
    return false;
  }

  get size(): number {
    return this.#entries.size;
  }
}

interface VerifiedQuery {
  readonly signature: string;
  readonly timestamp: string;
  readonly nonce: string;
}

function checkQuery(query: CallbackQuery, nowMs: number): VerifiedQuery {
  const signature = query.msg_signature ?? "";
  const timestamp = query.timestamp ?? "";
  const nonce = query.nonce ?? "";
  if (signature === "" || timestamp === "" || nonce === "") {
    throw new WecomCallbackError("missing_param");
  }
  if (!TIMESTAMP.test(timestamp) || !NONCE.test(nonce)) {
    throw new WecomCallbackError("bad_param");
  }
  const skew = Math.abs(Math.floor(nowMs / 1000) - Number(timestamp));
  if (skew > MAX_CLOCK_SKEW_SECONDS) {
    throw new WecomCallbackError("stale_timestamp");
  }
  return { signature, timestamp, nonce };
}

function verify(config: WecomCallbackConfig, query: VerifiedQuery, payload: string): void {
  const expected = computeSignature(config.callbackToken, query.timestamp, query.nonce, payload);
  if (!signatureMatches(query.signature, expected)) {
    throw new WecomCallbackError("bad_signature");
  }
}

function decrypt(config: WecomCallbackConfig, payload: string): string {
  try {
    return decryptMessage(config.aesKey, payload, config.corpId);
  } catch (error) {
    throw new WecomCallbackError(error instanceof WecomCryptoError ? error.reason : "bad_ciphertext");
  }
}

function parse(text: string): ReadonlyMap<string, string> {
  try {
    return parseFlatXml(text);
  } catch (error) {
    throw new WecomCallbackError(error instanceof WecomXmlError ? error.reason : "bad_xml");
  }
}

/** GET：URL 验证。返回解密后的 echostr 明文，原样回给企业微信。 */
export function handleUrlVerification(
  config: WecomCallbackConfig,
  query: CallbackQuery,
  nowMs: number,
): string {
  const verified = checkQuery(query, nowMs);
  const echostr = query.echostr ?? "";
  if (echostr === "") {
    throw new WecomCallbackError("missing_param");
  }
  verify(config, verified, echostr);
  return decrypt(config, echostr);
}

/** POST：消息与事件。 */
export function handleMessage(
  config: WecomCallbackConfig,
  query: CallbackQuery,
  body: string,
  options: { readonly nowMs: number; readonly replay: ReplayCache },
): InboundEvent {
  const verified = checkQuery(query, options.nowMs);

  const outer = parse(body);
  const encrypted = outer.get("Encrypt") ?? "";
  if (encrypted === "") {
    throw new WecomCallbackError("missing_encrypt");
  }
  verify(config, verified, encrypted);

  // 签名通过之后才记重放：伪造的请求不该占用缓存
  if (options.replay.seen(verified.signature, options.nowMs)) {
    throw new WecomCallbackError("replayed");
  }

  const inner = parse(decrypt(config, encrypted));

  // 内层字段是加密保护的，才是可信的
  if (inner.get("ToUserName") !== config.corpId) {
    throw new WecomCallbackError("wrong_corp");
  }
  const agentId = inner.get("AgentID") ?? "";
  if (!AGENT_ID.test(agentId) || agentId !== config.agentId) {
    throw new WecomCallbackError("wrong_agent");
  }
  const fromUser = inner.get("FromUserName") ?? "";
  if (!USER_ID.test(fromUser)) {
    throw new WecomCallbackError("bad_sender");
  }
  const createTimeText = inner.get("CreateTime") ?? "";
  if (!TIMESTAMP.test(createTimeText)) {
    throw new WecomCallbackError("bad_create_time");
  }
  const createTime = Number(createTimeText);

  const msgType = inner.get("MsgType") ?? "";
  if (msgType === "text") {
    const content = inner.get("Content") ?? "";
    const msgId = inner.get("MsgId") ?? "";
    if (content.trim() === "" || content.length > MAX_TEXT_LENGTH) {
      throw new WecomCallbackError("bad_content");
    }
    if (!MSG_ID.test(msgId)) {
      throw new WecomCallbackError("bad_msg_id");
    }
    return { kind: "text", fromUser, content, msgId, createTime };
  }

  if (msgType === "event" && inner.get("Event") === "template_card_event") {
    const eventKey = inner.get("EventKey") ?? "";
    const taskId = inner.get("TaskId") ?? "";
    if (!SHORT_TEXT.test(eventKey) || !SHORT_TEXT.test(taskId)) {
      throw new WecomCallbackError("bad_card_event");
    }
    return { kind: "card_click", fromUser, eventKey, taskId, createTime };
  }

  // 图片、语音、进入应用等事件：第一阶段不处理，但也不报错（平台会重试报错的回调）
  return { kind: "ignored", reason: msgType === "event" ? `event:${inner.get("Event") ?? ""}` : msgType };
}
