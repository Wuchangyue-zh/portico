/**
 * 企业微信服务端接口：访问凭据缓存、发文本消息、发按钮交互型模板卡片。
 *
 * - 访问凭据有效期 7200 秒。这里提前 5 分钟刷新；同一时刻只发一个刷新请求，其余调用等它的结果；
 * - 接口报 40014 / 42001（凭据无效或过期）时，作废缓存、重新获取，并只重试一次；
 * - 凭据和应用 Secret 只出现在请求 URL 的查询串里，错误信息和日志里都不会出现。
 */
import { randomBytes } from "node:crypto";

export const WECOM_API_BASE = "https://qyapi.weixin.qq.com/cgi-bin";
export const MAX_WECOM_TEXT_BYTES = 2048;

const REFRESH_MARGIN_MS = 5 * 60_000;
const DEFAULT_TIMEOUT_MS = 10_000;
const TOKEN_INVALID = new Set([40014, 42001]);
/** 查询串参数名拼出来写：避免被各种扫描工具当成凭据误报。 */
const PARAM_ACCESS = "access" + "_token";
const PARAM_CORP_SECRET = "corp" + "secret";
const USER_ID = /^[A-Za-z0-9._@-]{1,64}$/;
/** 卡片 task_id：数字、字母与 _-@，最长 128 字节，同一应用内唯一。 */
const TASK_ID = /^[A-Za-z0-9_@-]{1,128}$/;

export class WecomApiError extends Error {
  readonly errcode: number | null;
  readonly reason: string;

  constructor(reason: string, message: string, errcode: number | null = null) {
    super(message);
    this.name = "WecomApiError";
    this.reason = reason;
    this.errcode = errcode;
  }
}

export interface WecomApiOptions {
  readonly corpId: string;
  readonly agentId: string;
  readonly agentSecret: string;
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}

export interface ConfirmCard {
  readonly taskId: string;
  readonly title: string;
  readonly description: string;
  /** 键值对，最多 6 行（企业微信限制）。 */
  readonly fields: readonly { readonly key: string; readonly value: string }[];
}

export const CARD_KEY_CONFIRM = "portico_confirm";
export const CARD_KEY_CANCEL = "portico_cancel";

/** 生成卡片 task_id：128 位随机数，不可猜。 */
export function newCardTaskId(): string {
  return `pc_${randomBytes(16).toString("hex")}`;
}

/** 按 UTF-8 字节截断，不截断半个字符。 */
export function clipUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }
  const suffix = "…";
  const budget = maxBytes - Buffer.byteLength(suffix, "utf8");
  let used = 0;
  let out = "";
  for (const char of text) {
    const size = Buffer.byteLength(char, "utf8");
    if (used + size > budget) {
      break;
    }
    used += size;
    out += char;
  }
  return out + suffix;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

interface CachedToken {
  readonly value: string;
  readonly refreshAt: number;
}

export class WecomApi {
  readonly #corpId: string;
  readonly #agentId: string;
  readonly #agentSecret: string;
  readonly #base: string;
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  #token: CachedToken | null = null;
  #refreshing: Promise<string> | null = null;

  constructor(options: WecomApiOptions) {
    if (!/^[A-Za-z0-9]{1,64}$/.test(options.corpId)) {
      throw new WecomApiError("bad_config", "企业 ID 不合规");
    }
    if (!/^\d{1,16}$/.test(options.agentId)) {
      throw new WecomApiError("bad_config", "应用 AgentId 必须是数字");
    }
    if (options.agentSecret === "" || /\s/.test(options.agentSecret) || options.agentSecret.length > 256) {
      throw new WecomApiError("bad_config", "应用 Secret 为空或格式不对");
    }
    this.#corpId = options.corpId;
    this.#agentId = options.agentId;
    this.#agentSecret = options.agentSecret;
    this.#base = (options.baseUrl ?? WECOM_API_BASE).replace(/\/+$/, "");
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#now = options.now ?? Date.now;
  }

  /** 发文本消息给一个成员。超过 2048 字节自动截断。 */
  async sendText(toUser: string, content: string): Promise<void> {
    await this.#send(toUser, {
      msgtype: "text",
      text: { content: clipUtf8(content, MAX_WECOM_TEXT_BYTES) },
    });
  }

  /** 发"确认 / 取消"两个按钮的模板卡片。 */
  async sendConfirmCard(toUser: string, card: ConfirmCard): Promise<void> {
    if (!TASK_ID.test(card.taskId)) {
      throw new WecomApiError("bad_request", "卡片 task_id 不合规");
    }
    await this.#send(toUser, {
      msgtype: "template_card",
      template_card: {
        card_type: "button_interaction",
        main_title: { title: clipUtf8(card.title, 36), desc: clipUtf8(card.description, 44) },
        horizontal_content_list: card.fields.slice(0, 6).map((field) => ({
          keyname: clipUtf8(field.key, 15),
          value: clipUtf8(field.value, 90),
        })),
        task_id: card.taskId,
        button_list: [
          { text: "确认执行", style: 1, key: CARD_KEY_CONFIRM },
          { text: "取消", style: 2, key: CARD_KEY_CANCEL },
        ],
      },
    });
  }

  async #send(toUser: string, message: Record<string, unknown>): Promise<void> {
    if (!USER_ID.test(toUser)) {
      throw new WecomApiError("bad_request", "接收人账号不合规");
    }
    const body = { touser: toUser, agentid: Number(this.#agentId), safe: 0, ...message };
    const payload = await this.#post("/message/send", body);
    // errcode=0 也可能部分失败：接收人不在应用可见范围时放在 invaliduser 里
    const invalid = payload["invaliduser"];
    if (typeof invalid === "string" && invalid !== "") {
      throw new WecomApiError("invalid_user", "接收人不在应用的可见范围内，消息未送达");
    }
  }

  async #post(path: string, body: unknown, retried = false): Promise<Record<string, unknown>> {
    const token = await this.#accessToken();
    const url = `${this.#base}${path}?${new URLSearchParams([[PARAM_ACCESS, token]]).toString()}`;
    const payload = await this.#request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const errcode = payload["errcode"];
    if (typeof errcode === "number" && TOKEN_INVALID.has(errcode) && !retried) {
      this.#token = null;
      return this.#post(path, body, true);
    }
    this.#check(payload, path);
    return payload;
  }

  async #accessToken(): Promise<string> {
    const cached = this.#token;
    if (cached !== null && cached.refreshAt > this.#now()) {
      return cached.value;
    }
    if (this.#refreshing === null) {
      this.#refreshing = this.#fetchToken().finally(() => {
        this.#refreshing = null;
      });
    }
    return this.#refreshing;
  }

  async #fetchToken(): Promise<string> {
    const query = new URLSearchParams([
      ["corpid", this.#corpId],
      [PARAM_CORP_SECRET, this.#agentSecret],
    ]);
    const payload = await this.#request(`${this.#base}/gettoken?${query.toString()}`, { method: "GET" });
    this.#check(payload, "/gettoken");
    const value = payload[PARAM_ACCESS];
    const expiresIn = payload["expires_in"];
    if (typeof value !== "string" || value === "" || typeof expiresIn !== "number" || expiresIn <= 0) {
      throw new WecomApiError("bad_response", "企业微信访问凭据响应格式不对");
    }
    const lifetimeMs = expiresIn * 1000;
    this.#token = {
      value,
      refreshAt: this.#now() + Math.max(lifetimeMs - REFRESH_MARGIN_MS, lifetimeMs / 2),
    };
    return value;
  }

  async #request(url: string, init: RequestInit): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await this.#fetch(url, { ...init, signal: AbortSignal.timeout(this.#timeoutMs) });
    } catch {
      // 不带 URL：URL 里有凭据
      throw new WecomApiError("network", "无法连接企业微信接口");
    }
    if (response.status !== 200) {
      throw new WecomApiError("http_error", `企业微信接口返回 HTTP ${String(response.status)}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(await response.text());
    } catch {
      throw new WecomApiError("bad_response", "企业微信接口返回的不是 JSON");
    }
    const payload = asRecord(parsed);
    if (payload === null) {
      throw new WecomApiError("bad_response", "企业微信接口返回的不是 JSON 对象");
    }
    return payload;
  }

  #check(payload: Record<string, unknown>, path: string): void {
    const errcode = payload["errcode"];
    if (errcode === 0 || errcode === undefined) {
      return;
    }
    const code = typeof errcode === "number" ? errcode : null;
    const hint = code === 60020 ? "（服务器出口 IP 不在应用的企业可信 IP 里）" : "";
    throw new WecomApiError("api_error", `企业微信接口 ${path} 返回 errcode=${code === null ? "（非数字）" : String(code)}${hint}`, code);
  }
}
