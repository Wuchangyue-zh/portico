// 占位测试：验证工具链可用（TS + Vitest + 跨包按包名解析 + node Buffer），
// 第 4 步移植翻页与写语义测试时整体替换。
import { PACKAGE_ID as CONTRACT_PACKAGE_ID } from "@portico/contract";
import { describe, expect, it } from "vitest";

import { PACKAGE_ID } from "../src/index.ts";

describe("mock-legacy 示例工具链", () => {
  it("包入口可以被解析", () => {
    expect(PACKAGE_ID).toBe("@portico/mock-legacy");
  });

  it("能按包名解析工作区内的 @portico/contract", () => {
    expect(CONTRACT_PACKAGE_ID).toBe("@portico/contract");
  });

  it("base64url 编码不带填充（与 Python 版去掉 = 的结果一致）", () => {
    const encoded = Buffer.from("hi?").toString("base64url");

    expect(encoded).toBe("aGk_");
    expect(encoded).not.toContain("=");
  });
});
