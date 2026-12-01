/**
 * runtime 的错误导出：只重新导出，不重新定义。
 *
 * 错误类定义在 @portico/contract。跨包 instanceof 成立的前提是"同一个构造器"——
 * 一旦 runtime 里复制一份类定义，适配器与网关的 catch 就会静默漏掉对方的错误。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import * as contract from "@portico/contract";

import * as runtime from "../src/index.ts";
import { REPO_ROOT } from "./fixtures.ts";

/** runtime 必须逐一重新导出的名字（与 contract/src/errors.ts 的导出清单一致）。 */
const ERROR_EXPORTS = [
  "ERROR_CODES",
  "AlreadyExecuted",
  "AuditUnavailable",
  "Forbidden",
  "IdempotencyConflict",
  "InvalidContract",
  "PorticoError",
  "RateLimited",
  "Unauthorized",
  "UpstreamUnavailable",
  "ValidationError",
  "VersionConflict",
] as const;

describe("errors 的跨包一致性", () => {
  it.each(ERROR_EXPORTS)("%s 在 runtime 与 contract 里是同一个值", (name) => {
    // 逐个 toBe：不是"长得一样"，而是同一个对象。用 toEqual 会漏掉"复制了一份"的情况。
    expect(runtime[name]).toBe(contract[name]);
  });

  it("跨包 instanceof 成立", () => {
    // 适配器用 @portico/runtime 的 Forbidden，网关用 @portico/contract 的 PorticoError 捕获
    const thrownByAdapter = new runtime.Forbidden("拒绝");

    expect(thrownByAdapter).toBeInstanceOf(contract.PorticoError);
    expect(thrownByAdapter).toBeInstanceOf(contract.Forbidden);
    expect(thrownByAdapter.code).toBe(contract.ERROR_CODES.FORBIDDEN);
  });

  it("runtime/src/errors.ts 里没有类定义", () => {
    // 结构性守卫：这条测试读源码，防止有人日后"顺手"在 runtime 复制一份错误类。
    const source = readFileSync(join(REPO_ROOT, "packages", "runtime", "src", "errors.ts"), "utf8");

    expect(source).not.toContain("class ");
    expect(source).toContain("@portico/contract");
  });

  it("错误码与 httpStatus 在两个包里一致", () => {
    expect(new runtime.UpstreamUnavailable("x").httpStatus).toBe(503);
    expect(new contract.Unauthorized("x").httpStatus).toBe(401);
  });
});
