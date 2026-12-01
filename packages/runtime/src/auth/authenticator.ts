/**
 * 认证接口（认证设计 §3 / §5）。
 *
 * Portico 支持几种认证模式，**一次只启用一种**（`PORTICO_AUTH_MODE`）。每种模式只回答
 * 一个问题："这次请求是谁发的"，产出统一的 {@link AuthenticatedCaller}；之后的组映射、
 * 两层鉴权、审计、幂等全部与模式无关。
 *
 * 每个模式要实现两件事：
 *   - `precheck`：HTTP 层在**进入 MCP 协议之前**调用（D-33）。未认证的请求连
 *     initialize / tools/list 都不能做，也拿不到"你的头重复了"这种细节；
 *   - `authenticate`：工具调用时从（已排除重复头的）请求头里解析出调用人。
 *
 * 任何一步都**不得记录或回显凭据本身**：日志与错误信息里只出现原因类别。
 */
import { Unauthorized } from "../errors.ts";
import type { HeaderBag } from "../integrations/obot.ts";
import { getHeader } from "../integrations/obot.ts";

export type AuthMode = "obot" | "dev-token" | "assertion";

/** 认证结果。与模式无关，交给 IdentityBridge 映射成 Actor。 */
export interface AuthenticatedCaller {
  /** 旧系统认识的员工标识（数据归属键）。 */
  readonly subjectId: string;
  readonly displayName: string;
  /** 组名。由 GroupPolicy 映射成权限点与数据范围；未知组不给任何权限。 */
  readonly groups: ReadonlySet<string>;
}

export type PrecheckResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      /** 写进结构化日志的原因类别。不含凭据。 */
      readonly reason: string;
      /** 回给调用方的说明。不含凭据。 */
      readonly message: string;
      /** 401 时的 WWW-Authenticate 头（Bearer 类模式才有）。 */
      readonly challenge?: string;
    };

export interface Authenticator {
  readonly mode: AuthMode;
  /** 这个模式下参与信任判定的请求头（小写）。HTTP 层对它们做重复检测（D-30）。 */
  readonly watchedHeaders: readonly string[];
  /** HTTP 层的前置检查。`header(name)` 返回 rawHeaders 里该头的第一个值，缺失为 ""。 */
  precheck(header: (name: string) => string): Promise<PrecheckResult>;
  /** 解析调用人。失败抛 {@link Unauthorized}。 */
  authenticate(headers: HeaderBag): Promise<AuthenticatedCaller>;
}

// ---- Bearer 令牌 ----

export const HDR_AUTHORIZATION = "authorization";

/** Authorization 头的长度上限。正常的 JWT 也就一两 KB。 */
export const MAX_AUTHORIZATION_LENGTH = 8192;

/** RFC 6750 的 b64token。scheme 大小写不敏感。 */
const BEARER = /^Bearer +([A-Za-z0-9\-._~+/]+=*)$/i;

/** 401 时告诉客户端"这里要 Bearer 令牌"。 */
export const BEARER_CHALLENGE = 'Bearer realm="portico"';

/**
 * 从请求头里取 Bearer 令牌。头不存在返回 ""；存在但格式不对直接抛，
 * 不做"去掉空白再试一次"之类的宽松处理。
 */
export function bearerToken(headers: HeaderBag): string {
  return parseBearer(getHeader(headers, HDR_AUTHORIZATION));
}

/** 同上，入参是头的原始值。供 precheck 直接用 rawHeaders 的值。 */
export function parseBearer(raw: string): string {
  if (raw === "") {
    return "";
  }
  if (raw.length > MAX_AUTHORIZATION_LENGTH) {
    throw new Unauthorized("Authorization 头过长", { details: { reason: "token_too_long" } });
  }
  const match = BEARER.exec(raw);
  if (match === null) {
    throw new Unauthorized("Authorization 头必须是 Bearer 令牌", {
      details: { reason: "bad_scheme" },
    });
  }
  return match[1] ?? "";
}

/** 从 Unauthorized 的 details 里取原因类别，取不到就给一个笼统的。 */
export function unauthorizedReason(error: unknown, fallback = "unauthorized"): string {
  if (error instanceof Unauthorized) {
    const reason = error.details["reason"];
    if (typeof reason === "string" && reason !== "") {
      return reason;
    }
  }
  return fallback;
}

// ---- 员工标识与组名的格式约束（dev-token / assertion 共用） ----

/**
 * 员工标识：旧系统要拿它当数据归属键，所以只收保守的字符集。
 * 工号、邮箱前缀、钉钉/企业微信 userid 都在这个范围内。
 */
export const SUBJECT_ID_PATTERN = /^[A-Za-z0-9._@:-]{1,128}$/;

export const MAX_GROUP_LENGTH = 128;
export const MAX_GROUPS = 200;

/** 控制字符与格式字符（含零宽字符）：组名里出现它们只会让"看起来相同"的组不相等。 */
const INVISIBLE = /[\p{Cc}\p{Cf}]/u;

export function isValidSubjectId(value: unknown): value is string {
  return typeof value === "string" && SUBJECT_ID_PATTERN.test(value);
}

export function isValidGroupName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= MAX_GROUP_LENGTH &&
    value.trim() === value &&
    !INVISIBLE.test(value)
  );
}
