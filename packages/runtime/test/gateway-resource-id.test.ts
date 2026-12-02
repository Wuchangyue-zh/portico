import { describe, expect, it } from "vitest";

import { MAX_AUDIT_RESOURCE_ID_LENGTH, resourceIdOf } from "../src/index.ts";

describe("R10-12：审计的 resource_id", () => {
  it("字符串原样记录", () => {
    expect(resourceIdOf({ customer_id: "C-1001" })).toBe("C-1001");
    expect(resourceIdOf({ region: "south-china" })).toBe("south-china");
  });

  it("超长字符串截到 128 字符", () => {
    expect(resourceIdOf({ customer_id: "x".repeat(10_000) })).toBe("x".repeat(MAX_AUDIT_RESOURCE_ID_LENGTH));
  });

  it("数组、对象、数字、空串：记 null，不把模型给的结构写进审计", () => {
    expect(resourceIdOf({ region: ["south-china", "north-china"] })).toBeNull();
    expect(resourceIdOf({ customer_id: { toString: () => "C-1" } })).toBeNull();
    expect(resourceIdOf({ order_id: 42 })).toBeNull();
    expect(resourceIdOf({ customer_id: "" })).toBeNull();
  });

  it("原型链上的值不算", () => {
    const params = Object.create({ customer_id: "C-inherited" }) as Record<string, unknown>;
    expect(resourceIdOf(params)).toBeNull();
  });
});
