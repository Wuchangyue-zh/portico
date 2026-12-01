/**
 * 错误类型测试：错误码、HTTP 状态、响应体结构必须与 Python 版逐项对应。
 *
 * Agent 靠错误码决定"重试 / 换参数 / 停下来问用户"，所以这些值是契约的一部分，
 * 不能因为重构而悄悄变化。测试名由本表驱动（Python 侧没有对应文件，
 * errors.py 的行为由 gateway 与 MCP 层间接覆盖）。
 */
import { describe, expect, it } from "vitest";

import {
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
} from "../src/index.ts";

interface ErrorCase {
  readonly label: string;
  readonly error: PorticoError;
  readonly code: string;
  readonly httpStatus: number;
}

const CASES: readonly ErrorCase[] = [
  { label: "PorticoError", error: new PorticoError("x"), code: "INTERNAL", httpStatus: 500 },
  {
    label: "AuditUnavailable",
    error: new AuditUnavailable("x"),
    code: "AUDIT_UNAVAILABLE",
    httpStatus: 503,
  },
  {
    label: "AlreadyExecuted",
    error: new AlreadyExecuted("x"),
    code: "ALREADY_EXECUTED",
    httpStatus: 409,
  },
  { label: "Unauthorized", error: new Unauthorized("x"), code: "UNAUTHORIZED", httpStatus: 401 },
  { label: "Forbidden", error: new Forbidden("x"), code: "FORBIDDEN", httpStatus: 403 },
  {
    label: "ValidationError",
    error: new ValidationError("x"),
    code: "VALIDATION_ERROR",
    httpStatus: 400,
  },
  {
    label: "VersionConflict",
    error: new VersionConflict("x"),
    code: "VERSION_CONFLICT",
    httpStatus: 409,
  },
  {
    label: "UpstreamUnavailable",
    error: new UpstreamUnavailable("x"),
    code: "UPSTREAM_UNAVAILABLE",
    httpStatus: 503,
  },
  { label: "RateLimited", error: new RateLimited("x"), code: "RATE_LIMITED", httpStatus: 429 },
  {
    label: "IdempotencyConflict",
    error: new IdempotencyConflict("x"),
    code: "IDEMPOTENCY_CONFLICT",
    httpStatus: 409,
  },
  {
    label: "InvalidContract",
    error: new InvalidContract("x"),
    code: "INVALID_CONTRACT",
    httpStatus: 422,
  },
];

describe("errors.ts", () => {
  it.each(CASES)("$label：code 与 httpStatus 与 Python 版一致", ({ error, code, httpStatus }) => {
    expect(error.code).toBe(code);
    expect(error.httpStatus).toBe(httpStatus);
    // 错误码字典必须与类上的字面量同步，避免两处各改各的
    expect(ERROR_CODES[error.code]).toBe(code);
  });

  it.each(CASES)("$label：name 是类名，且 instanceof PorticoError", ({ label, error }) => {
    expect(error.name).toBe(label);
    expect(error).toBeInstanceOf(PorticoError);
    expect(error).toBeInstanceOf(Error);
  });

  it.each(CASES)("$label：details 默认为空对象", ({ error }) => {
    expect(error.details).toEqual({});
  });

  it("details 会被原样保留", () => {
    const error = new Forbidden("拒绝", { details: { field: "region" } });

    expect(error.details).toEqual({ field: "region" });
    expect(error.message).toBe("拒绝");
  });

  it("cause 会被保留（对应 Python 的 raise ... from exc）", () => {
    const cause = new Error("底层原因");
    const error = new ValidationError("入参不合法", { cause });

    expect(error.cause).toBe(cause);
  });

  it("toDict 产出与 Python to_dict 同形的响应体", () => {
    const error = new Unauthorized("令牌已过期", { details: { reason: "expired" } });

    expect(error.toDict("trc_abc")).toEqual({
      error: {
        code: "UNAUTHORIZED",
        message: "令牌已过期",
        details: { reason: "expired" },
        trace_id: "trc_abc",
      },
    });
  });

  it("没有 toJSON：否则 JSON.stringify 会传入键名，把 trace_id 悄悄写错", () => {
    // B2-2 的回归守卫。Python 的 to_dict 显式传 trace_id，TS 侧同名同义；
    // 一旦有人把 toDict 改回 toJSON，JSON.stringify 会调用 toJSON("") / toJSON("error")，
    // 响应体里的 trace_id 就变成空串或属性名，且不会有任何报错。
    const error = new Forbidden("拒绝");

    expect("toJSON" in error).toBe(false);
    expect(JSON.stringify(error)).not.toContain("trace_id");
  });
});
