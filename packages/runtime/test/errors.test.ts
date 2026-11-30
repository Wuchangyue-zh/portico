/**
 * runtime 的错误导出：只重新导出，不重新定义。
 *
 * 错误类定义在 @portico/contract。跨包 instanceof 成立的前提是"同一个构造器"——
 * 一旦 runtime 里复制一份类定义，适配器与网关的 catch 就会静默漏掉对方的错误。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  ERROR_CODES as CONTRACT_ERROR_CODES,
  Forbidden as ContractForbidden,
  PorticoError as ContractPorticoError,
  Unauthorized as ContractUnauthorized,
} from "@portico/contract";

import {
  ERROR_CODES,
  Forbidden,
  PorticoError,
  Unauthorized,
  UpstreamUnavailable,
} from "../src/index.ts";
import { REPO_ROOT } from "./fixtures.ts";

describe("errors 的跨包一致性", () => {
  it("runtime 与 contract 导出的是同一个构造器", () => {
    expect(PorticoError).toBe(ContractPorticoError);
    expect(Forbidden).toBe(ContractForbidden);
    expect(Unauthorized).toBe(ContractUnauthorized);
    expect(ERROR_CODES).toBe(CONTRACT_ERROR_CODES);
  });

  it("跨包 instanceof 成立", () => {
    // 适配器用 @portico/runtime 的 Forbidden，网关用 @portico/contract 的 PorticoError 捕获
    const thrownByAdapter = new Forbidden("拒绝");

    expect(thrownByAdapter).toBeInstanceOf(ContractPorticoError);
    expect(thrownByAdapter).toBeInstanceOf(ContractForbidden);
    expect(thrownByAdapter.code).toBe(CONTRACT_ERROR_CODES.FORBIDDEN);
  });

  it("runtime/src/errors.ts 里没有类定义", () => {
    // 结构性守卫：这条测试读源码，防止有人日后"顺手"在 runtime 复制一份错误类。
    const source = readFileSync(join(REPO_ROOT, "packages", "runtime", "src", "errors.ts"), "utf8");

    expect(source).not.toContain("class ");
    expect(source).toContain("@portico/contract");
  });

  it("错误码与 httpStatus 在两个包里一致", () => {
    expect(new UpstreamUnavailable("x").httpStatus).toBe(503);
    expect(new ContractUnauthorized("x").httpStatus).toBe(401);
  });
});
