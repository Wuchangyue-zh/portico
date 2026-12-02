/**
 * 审计 `reason_code` 的取值清单（§16.2）。
 *
 * 为什么要有固定清单：`reason_code` 是机器可读字段，监控与告警都按它聚合。
 * 如果每个调用点各写各的字符串，"按原因码统计拒绝"这件事就做不成了。所以
 * 所有出口只能从这里取值，并且有一条测试遍历网关的全部出口，断言写入的
 * code 都在本清单里。
 *
 * `reason_detail` 放给人看的说明（例如 policy 给出的"超出授权范围"），
 * **不放原始入参**，超长会被截断到 500 字符。
 */

/** 审计原因码。新增取值必须同时更新这里、测试与文档。 */
export const AUDIT_REASON_CODES = {
  /** 正常执行完成（含只读返回数据）。 */
  OK: "OK",
  /** 无权限、超出数据范围、或能力不可见。 */
  FORBIDDEN: "FORBIDDEN",
  /** 身份无效。 */
  UNAUTHORIZED: "UNAUTHORIZED",
  /** 入参不合法、缺少或不合法幂等键、大整数等。 */
  VALIDATION_ERROR: "VALIDATION_ERROR",
  /** 能力不存在、未发布，或对当前主体不可见。 */
  CAPABILITY_UNAVAILABLE: "CAPABILITY_UNAVAILABLE",
  /** 同一幂等键的并发请求或不同参数。 */
  IDEMPOTENCY_CONFLICT: "IDEMPOTENCY_CONFLICT",
  /** 同一幂等键的重放（返回首次结果）。 */
  IDEMPOTENT_REPLAY: "IDEMPOTENT_REPLAY",
  /** 上游不可用、超时、结果未知。 */
  UPSTREAM_UNAVAILABLE: "UPSTREAM_UNAVAILABLE",
  /** 审计写不进去而扣住结果。 */
  AUDIT_UNAVAILABLE: "AUDIT_UNAVAILABLE",
  /** 非 PorticoError 的内部错误。 */
  INTERNAL: "INTERNAL",
  /** 人工核对结论：上游确实执行过（§16.3）。 */
  MANUAL_RESOLVE_EXECUTED: "MANUAL_RESOLVE_EXECUTED",
  /** 人工核对结论：上游没有执行（§16.3）。 */
  MANUAL_RESOLVE_NOT_EXECUTED: "MANUAL_RESOLVE_NOT_EXECUTED",
  /** 员工未登记或已被停用（db 策略来源，Console 设计 §5.3）。 */
  SUBJECT_DISABLED: "SUBJECT_DISABLED",
  /** 能力被管理员临时停用（Console 设计 §5.4）。 */
  CAPABILITY_DISABLED: "CAPABILITY_DISABLED",
} as const;

export type AuditReasonCode = (typeof AUDIT_REASON_CODES)[keyof typeof AUDIT_REASON_CODES];

/** 取值集合，供校验与测试使用。 */
export const AUDIT_REASON_CODE_VALUES: ReadonlySet<string> = new Set(
  Object.values(AUDIT_REASON_CODES),
);

/**
 * 数据库 `reason_code` 列的正则（`^[A-Z][A-Z0-9_]*$`）。
 *
 * 单独导出，是因为 CLI 与测试都要用它校验"手写的 code 是否合法"。
 */
export const AUDIT_REASON_CODE_PATTERN = /^[A-Z][A-Z0-9_]*$/;

/** `reason_detail` 的最大长度，与 0003 的 CHECK 一致。 */
export const AUDIT_REASON_DETAIL_MAX_LENGTH = 500;

/** 截断 `reason_detail`，并保证不超长。 */
export function clampReasonDetail(detail: string | undefined): string | undefined {
  if (detail === undefined) {
    return undefined;
  }
  return detail.length <= AUDIT_REASON_DETAIL_MAX_LENGTH
    ? detail
    : detail.slice(0, AUDIT_REASON_DETAIL_MAX_LENGTH);
}

/** 这个字符串是不是合法的原因码。 */
export function isAuditReasonCode(value: string): value is AuditReasonCode {
  return AUDIT_REASON_CODE_VALUES.has(value);
}

/**
 * 把平台错误码映射成审计原因码。
 *
 * 两者不是一一对应（原因码清单是固定的 14 个），映射规则：
 *   - `VERSION_CONFLICT` → `VALIDATION_ERROR`：版本过期是调用方的输入问题，
 *     处置方式与入参不合法相同（重新读取后重试）；
 *   - `RATE_LIMITED` → `UPSTREAM_UNAVAILABLE`：都是"稍后重试"；
 *   - `INVALID_CONTRACT` → `INTERNAL`：契约问题是发布期错误，不该出现在运行期；
 *   - 其余同名直接对应。
 */
export function reasonCodeFromErrorCode(code: string): AuditReasonCode {
  switch (code) {
    case "FORBIDDEN":
      return AUDIT_REASON_CODES.FORBIDDEN;
    case "UNAUTHORIZED":
      return AUDIT_REASON_CODES.UNAUTHORIZED;
    case "VALIDATION_ERROR":
    case "VERSION_CONFLICT":
      return AUDIT_REASON_CODES.VALIDATION_ERROR;
    case "IDEMPOTENCY_CONFLICT":
      return AUDIT_REASON_CODES.IDEMPOTENCY_CONFLICT;
    case "UPSTREAM_UNAVAILABLE":
    case "RATE_LIMITED":
      return AUDIT_REASON_CODES.UPSTREAM_UNAVAILABLE;
    case "AUDIT_UNAVAILABLE":
      return AUDIT_REASON_CODES.AUDIT_UNAVAILABLE;
    default:
      return AUDIT_REASON_CODES.INTERNAL;
  }
}
