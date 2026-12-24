/**
 * Portico 与客服平台薄接口之间的线上协议（设计 §4.1）。两边各有一份实现，
 * 旧系统那份在 platform_management_api 的 portico/ 目录里，改这里必须同步改那边。
 */

/** 委托令牌的 typ。旧系统只认这个值，防止拿别的 JWT（例如机器人断言）来冒充。 */
export const DELEGATION_TYP = "portico-delegation+jwt";

/** 委托令牌最长寿命。旧系统按同一上限拒绝。 */
export const MAX_DELEGATION_LIFETIME_SECONDS = 60;

/** 薄接口的路径前缀：`POST {base}/portico/v1/{capability_id}`。 */
export const THIN_API_PREFIX = "/portico/v1/";

/** 薄接口返回的错误码。旧系统只会返回这几个；其他值一律当作上游故障。 */
export const LEGACY_ERROR_CODES = [
  "TOKEN_INVALID",
  "SUBJECT_UNKNOWN",
  "SUBJECT_DISABLED",
  "NO_DATA_SCOPE",
  "VALIDATION_ERROR",
  "INTERNAL",
] as const;

export type LegacyErrorCode = (typeof LEGACY_ERROR_CODES)[number];

/** 响应体上限。50 家医院远小于这个数，超了说明对端不对劲。 */
export const MAX_RESPONSE_BYTES = 1024 * 1024;
