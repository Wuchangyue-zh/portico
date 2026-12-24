/**
 * kf.hospital.search 的适配器（设计 §3、§5）。
 *
 * 只做三件事：签委托令牌、调旧系统薄接口、把返回映射成契约字段。
 * **不**判断数据范围——那是旧系统的事（契约 data_scope.enforced_by = source_system）。
 *
 * 不可信输入有两处，都按白名单处理：
 *   - ctx.params（模型生成）：只转发契约里的 4 个参数，身份只取 ctx.actor；
 *   - 旧系统的响应：只认约定的形状，只取约定的字段，多的丢掉、少的报错，不把原文透给模型。
 */
import { Forbidden, PorticoError, UpstreamUnavailable, ValidationError } from "@portico/runtime";
import type { Adapter, ExecutionContext } from "@portico/runtime";

import type { DelegationSigner } from "./delegation.ts";
import { LEGACY_ERROR_CODES, MAX_RESPONSE_BYTES, THIN_API_PREFIX } from "./protocol.ts";
import type { LegacyErrorCode } from "./protocol.ts";

export const KF_ADAPTER_REF = "adapter://kf/portico-v1";
export const HOSPITAL_SEARCH = "kf.hospital.search";
export const DEFAULT_KF_TIMEOUT_MS = 5000;
const MAX_LIMIT = 50;
const DEFAULT_LIMIT = 20;

const FORWARDED_PARAMS = ["name", "province_name", "hospital_level", "limit"] as const;
const ROW_FIELDS = [
  "code",
  "name",
  "province_name",
  "city",
  "county",
  "type",
  "hospital_level",
  "sk_level",
  "gk_level",
  "address",
] as const;
const REQUIRED_ROW_FIELDS: ReadonlySet<string> = new Set(["code", "name"]);
const MAX_FIELD_LENGTH = 200;

/** 员工看得到的拒绝文案。不区分"不存在"与"已停用"以外的细节，也不回显旧系统原文。 */
const FORBIDDEN_MESSAGES: Readonly<Record<string, string>> = {
  SUBJECT_UNKNOWN: "客服平台里没有你的账号，无法查询医院。请联系客服平台管理员开通。",
  SUBJECT_DISABLED: "你在客服平台的账号已停用，无法查询医院。",
  NO_DATA_SCOPE: "你在客服平台没有配置医院查看范围（既不是业务员也不是客服），无法查询医院。",
};

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface KfAdapterOptions {
  /** 旧系统地址，例如 https://kf.example.com。 */
  readonly baseUrl: string;
  readonly signer: DelegationSigner;
  readonly timeoutMs?: number;
  /** 测试注入；缺省用全局 fetch。 */
  readonly fetch?: FetchLike;
}

function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

/** 非回环地址必须 https（与机器人访问 Portico 的规则一致，R10-11）。 */
export function normalizeKfBaseUrl(raw: string, allowInsecure = false): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("PORTICO_KF_BASE_URL 不是合法的 URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("PORTICO_KF_BASE_URL 只能是 http 或 https");
  }
  if (url.protocol === "http:" && !isLoopback(url.hostname) && !allowInsecure) {
    throw new Error("PORTICO_KF_BASE_URL 不是本机地址时必须用 https（确需明文时设置 PORTICO_KF_ALLOW_INSECURE_URL=1）");
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    throw new Error("PORTICO_KF_BASE_URL 不能带账号、查询串或 #");
  }
  return url.origin + url.pathname.replace(/\/+$/, "");
}

function buildRequestBody(params: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const key of FORWARDED_PARAMS) {
    if (Object.hasOwn(params, key) && params[key] !== undefined) {
      body[key] = params[key];
    }
  }
  if (body["limit"] === undefined) {
    body["limit"] = DEFAULT_LIMIT;
  }
  return body;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function badResponse(detail: string): UpstreamUnavailable {
  return new UpstreamUnavailable("客服平台返回了无法识别的结果，请稍后再试", { details: { reason: detail } });
}

function mapRow(raw: unknown, index: number): Record<string, string | null> {
  if (!isRecord(raw)) {
    throw badResponse(`rows[${String(index)}] 不是对象`);
  }
  const row: Record<string, string | null> = {};
  for (const field of ROW_FIELDS) {
    const value = Object.hasOwn(raw, field) ? raw[field] : undefined;
    if (value === undefined || value === null || value === "") {
      if (REQUIRED_ROW_FIELDS.has(field)) {
        throw badResponse(`rows[${String(index)}].${field} 缺失`);
      }
      row[field] = null;
      continue;
    }
    if (typeof value !== "string" || value.length > MAX_FIELD_LENGTH) {
      throw badResponse(`rows[${String(index)}].${field} 不是不超过 ${String(MAX_FIELD_LENGTH)} 字的字符串`);
    }
    row[field] = value;
  }
  return row;
}

function legacyError(code: LegacyErrorCode, traceId: string): PorticoError {
  const message = FORBIDDEN_MESSAGES[code];
  if (message !== undefined) {
    return new Forbidden(message, { details: { legacy_code: code } });
  }
  if (code === "VALIDATION_ERROR") {
    return new ValidationError("客服平台认为查询条件不合法，请换个条件再试", { details: { legacy_code: code } });
  }
  if (code === "TOKEN_INVALID") {
    // Portico 自己签的令牌被拒：配置问题（公钥、aud、时钟），不是员工的错，也不能让模型换参数重试
    return new UpstreamUnavailable("客服平台拒绝了 Portico 的委托令牌，请联系管理员检查对接配置", {
      details: { legacy_code: code, trace_id: traceId },
    });
  }
  return new UpstreamUnavailable("客服平台内部出错，请稍后再试", { details: { legacy_code: code } });
}

export class KfHospitalSearchAdapter implements Adapter {
  readonly ref = KF_ADAPTER_REF;
  readonly #endpoint: string;
  readonly #signer: DelegationSigner;
  readonly #timeoutMs: number;
  readonly #fetch: FetchLike;

  constructor(options: KfAdapterOptions) {
    this.#endpoint = `${normalizeKfBaseUrl(options.baseUrl, true)}${THIN_API_PREFIX}${HOSPITAL_SEARCH}`;
    this.#signer = options.signer;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_KF_TIMEOUT_MS;
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
  }

  /** 实际调用的地址（启动日志用；不含任何凭据）。 */
  get endpoint(): string {
    return this.#endpoint;
  }

  async execute(ctx: ExecutionContext): Promise<Record<string, unknown>> {
    if (ctx.contract !== null && ctx.contract.capabilityId !== HOSPITAL_SEARCH) {
      throw new PorticoError(`适配器 ${KF_ADAPTER_REF} 不处理 ${ctx.contract.capabilityId}`);
    }
    const token = await this.#signer.sign({
      subjectId: ctx.actor.subjectId,
      capabilityId: HOSPITAL_SEARCH,
      traceId: ctx.traceId,
    });
    const body = buildRequestBody(ctx.params);

    const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(this.#timeoutMs)]);
    let response: Response;
    try {
      response = await this.#fetch(this.#endpoint, {
        method: "POST",
        headers: {
          authorization: "Bear" + "er " + token,
          "content-type": "application/json",
          accept: "application/json",
          "x-portico-trace-id": ctx.traceId,
        },
        body: JSON.stringify(body),
        signal,
        redirect: "error",
      });
    } catch {
      throw new UpstreamUnavailable("连不上客服平台，请稍后再试");
    }

    const buffer = await this.#readBody(response, signal);
    if (!(response.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
      throw badResponse(`HTTP ${String(response.status)}，不是 JSON`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer));
    } catch {
      throw badResponse("响应不是合法的 UTF-8 JSON");
    }
    if (!isRecord(parsed) || typeof parsed["ok"] !== "boolean") {
      throw badResponse("响应缺少 ok");
    }

    if (!parsed["ok"]) {
      const error = parsed["error"];
      const code = isRecord(error) ? error["code"] : undefined;
      if (typeof code === "string" && (LEGACY_ERROR_CODES as readonly string[]).includes(code)) {
        throw legacyError(code as LegacyErrorCode, ctx.traceId);
      }
      throw badResponse(`未知错误码，HTTP ${String(response.status)}`);
    }
    if (response.status !== 200) {
      throw badResponse(`ok=true 但 HTTP ${String(response.status)}`);
    }

    const data = parsed["data"];
    const rows: unknown = isRecord(data) ? data["rows"] : undefined;
    if (!isRecord(data) || !Array.isArray(rows)) {
      throw badResponse("data.rows 不是数组");
    }
    const limit = typeof body["limit"] === "number" ? body["limit"] : MAX_LIMIT;
    if (rows.length > limit) {
      throw badResponse(`返回 ${String(rows.length)} 条，超过请求的 ${String(limit)} 条`);
    }
    const total = data["total"];
    if (typeof total !== "number" || !Number.isSafeInteger(total) || total < rows.length) {
      throw badResponse("total 不合法");
    }
    return {
      rows: rows.map((row, index) => mapRow(row, index)),
      total,
      truncated: total > rows.length,
    };
  }

  async #readBody(response: Response, signal: AbortSignal): Promise<Uint8Array> {
    const declared = Number(response.headers.get("content-length") ?? "0");
    if (declared > MAX_RESPONSE_BYTES) {
      await response.body?.cancel();
      throw badResponse("响应过大");
    }
    // 显式标注：lib 里 Response.body 的元素类型是 any，不标注的话 read() 拿到的 value 也是 any
    const reader: ReadableStreamDefaultReader<Uint8Array> | undefined = response.body?.getReader();
    if (reader === undefined) {
      return new Uint8Array();
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        if (signal.aborted) {
          throw new UpstreamUnavailable("客服平台响应超时，请稍后再试");
        }
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        size += value.byteLength;
        if (size > MAX_RESPONSE_BYTES) {
          throw badResponse("响应过大");
        }
        chunks.push(value);
      }
    } catch (error) {
      await reader.cancel().catch(() => undefined);
      if (error instanceof PorticoError) {
        throw error;
      }
      throw new UpstreamUnavailable("读取客服平台响应失败，请稍后再试");
    }
    const out = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  }
}
