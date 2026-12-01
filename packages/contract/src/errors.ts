/**
 * 统一错误码。
 *
 * 错误码是能力契约的一部分：Agent 要根据错误码决定"重试 / 换参数 / 停下来问用户"，
 * 所以错误语义必须稳定，不能用 500 糊弄。
 *
 * 对应 poc-python-final:poc/src/portico_poc/errors.py。约定：
 *   - 错误码与 httpStatus 必须与 Python 版逐字一致；
 *   - 只用可擦除语法（erasableSyntaxOnly），因此错误码用 `as const` 对象而不是 enum；
 *   - `to_dict` 改名为 **`toDict`**，不能叫 `toJSON`：`JSON.stringify` 会自动调用
 *     `toJSON(key)`，嵌套时传进来的是属性名，trace_id 会被悄悄写成 `""` 或键名。
 */
export const ERROR_CODES = {
  INTERNAL: "INTERNAL",
  UNAUTHORIZED: "UNAUTHORIZED",
  FORBIDDEN: "FORBIDDEN",
  VALIDATION_ERROR: "VALIDATION_ERROR",
  VERSION_CONFLICT: "VERSION_CONFLICT",
  UPSTREAM_UNAVAILABLE: "UPSTREAM_UNAVAILABLE",
  RATE_LIMITED: "RATE_LIMITED",
  IDEMPOTENCY_CONFLICT: "IDEMPOTENCY_CONFLICT",
  INVALID_CONTRACT: "INVALID_CONTRACT",
  /**
   * 审计写不进去而扣住了结果。**不是**普通的"上游不可用"：
   * 调用方如果换一个新键重试，可能会重复执行；必须用**同一个幂等键**重试，
   * 那会走到重放分支，把已经执行过的那次结果取回来。
   */
  AUDIT_UNAVAILABLE: "AUDIT_UNAVAILABLE",
  /**
   * 人工核对确认"上游已经执行过"，但结果没有缓存（或不需要缓存）。
   * 调用方**不要**换新键重试——那会造成重复执行；应把这次当作已完成。
   */
  ALREADY_EXECUTED: "ALREADY_EXECUTED",
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

export interface PorticoErrorOptions {
  readonly details?: Readonly<Record<string, unknown>>;
  /** 底层原因（例如 Ajv 的校验错误），对齐 Python 的 `raise ... from exc`。 */
  readonly cause?: unknown;
}

/** `toDict` 产出的响应体形状，与 Python 版 `to_dict` 的返回结构一致。 */
export interface PorticoErrorEnvelope {
  error: {
    code: ErrorCode;
    message: string;
    details: Readonly<Record<string, unknown>>;
    trace_id: string;
  };
}

/** 所有平台错误的基类。code 会出现在响应体与审计记录中。 */
export class PorticoError extends Error {
  readonly code: ErrorCode = ERROR_CODES.INTERNAL;
  readonly httpStatus: number = 500;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(message: string, options: PorticoErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = new.target.name;
    this.details = options.details ?? {};
  }

  toDict(traceId: string): PorticoErrorEnvelope {
    return {
      error: {
        code: this.code,
        message: this.message,
        details: this.details,
        trace_id: traceId,
      },
    };
  }
}

/** 身份无效或已过期。调用方应要求重新登录，绝不能猜凭据。 */
export class Unauthorized extends PorticoError {
  // 声明为字面量类型：调用方可以按 code 收窄，不必再断言。
  override readonly code = ERROR_CODES.UNAUTHORIZED;
  override readonly httpStatus: number = 401;
}

/** 无操作权限或超出数据范围。明确拒绝，绝不重试绕过。 */
export class Forbidden extends PorticoError {
  override readonly code = ERROR_CODES.FORBIDDEN;
  override readonly httpStatus: number = 403;
}

/** 入参不合法。调用方可根据 schema 修正一次。 */
export class ValidationError extends PorticoError {
  override readonly code = ERROR_CODES.VALIDATION_ERROR;
  override readonly httpStatus: number = 400;
}

/** 目标记录已被他人修改。必须重新读取后再提交。 */
export class VersionConflict extends PorticoError {
  override readonly code = ERROR_CODES.VERSION_CONFLICT;
  override readonly httpStatus: number = 409;
}

/** 上游暂不可用。可做有界退避重试，并如实告知部分失败。 */
export class UpstreamUnavailable extends PorticoError {
  override readonly code = ERROR_CODES.UPSTREAM_UNAVAILABLE;
  override readonly httpStatus: number = 503;
}

/** 超出限流。按 Retry-After 延迟，不要并发轰炸。 */
export class RateLimited extends PorticoError {
  override readonly code = ERROR_CODES.RATE_LIMITED;
  override readonly httpStatus: number = 429;
}

/** 同一幂等键对应不同参数。停止调用，需要新的业务指令。 */
export class IdempotencyConflict extends PorticoError {
  override readonly code = ERROR_CODES.IDEMPOTENCY_CONFLICT;
  override readonly httpStatus: number = 409;
}

/** 能力契约本身不合规。属于发布期错误，不应出现在运行期。 */
export class InvalidContract extends PorticoError {
  override readonly code = ERROR_CODES.INVALID_CONTRACT;
  override readonly httpStatus: number = 422;
}

/**
 * 审计写不进去，因此结果被扣住。503：这是"稍后用同一个键重试就好"的暂时性故障，
 * 不是调用方的错。
 */
export class AuditUnavailable extends PorticoError {
  override readonly code = ERROR_CODES.AUDIT_UNAVAILABLE;
  override readonly httpStatus: number = 503;
}

/**
 * 人工核对结论为"已执行"：重放时返回它，不再调用适配器。
 *
 * 409 而不是 503：这不是暂时性故障，重试没有意义——调用方应当把它当成
 * "那次调用其实成功了，只是结果没有缓存"。
 */
export class AlreadyExecuted extends PorticoError {
  override readonly code = ERROR_CODES.ALREADY_EXECUTED;
  override readonly httpStatus: number = 409;
}
