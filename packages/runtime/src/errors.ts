/**
 * 错误类型：runtime 只重新导出，不重新定义。
 *
 * 错误类定义在 @portico/contract（见迁移计划 §11 的决策记录）。这里必须保持
 * "同一个类"——适配器、网关、MCP 层各自 import 到的是同一个构造器，
 * `instanceof PorticoError` 才能跨包成立。重新定义一份会让跨包的 catch 静默失效。
 */
export {
  ERROR_CODES,
  AlreadyExecuted,
  AuditUnavailable,
  Forbidden,
  IdempotencyConflict,
  InvalidContract,
  PorticoError,
  RateLimited,
  Unauthorized,
  UpstreamUnavailable,
  ValidationError,
  VersionConflict,
} from "@portico/contract";

export type { ErrorCode, PorticoErrorEnvelope, PorticoErrorOptions } from "@portico/contract";
