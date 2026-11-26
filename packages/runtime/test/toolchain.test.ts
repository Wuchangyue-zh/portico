// 占位测试：只验证工具链可用（TS + Vitest + node:crypto），
// 第 3 步移植 identity/policy/gateway 测试时整体替换。
import { createHmac, timingSafeEqual } from "node:crypto";

import { describe, expect, it } from "vitest";

import { PACKAGE_ID } from "../src/index.ts";

describe("runtime 包工具链", () => {
  it("包入口可以被解析", () => {
    expect(PACKAGE_ID).toBe("@portico/runtime");
  });

  it("node:crypto 提供 HMAC-SHA256 与等长比对", () => {
    const key = "poc-only-not-a-real-key";
    const left = createHmac("sha256", key).update("payload").digest();
    const right = createHmac("sha256", key).update("payload").digest();

    // 迁移计划 §5：timingSafeEqual 要求两侧长度一致，比对前必须先确认
    expect(left.length).toBe(right.length);
    expect(timingSafeEqual(left, right)).toBe(true);
  });
});
