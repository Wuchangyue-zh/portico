/**
 * 规范化 JSON 的单元测试。
 *
 * 对应 Python 的 `json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)`。
 * 这份序列化的结果会进翻页游标的绑定摘要和写入幂等的参数指纹，所以"语义相同 ⇒ 字节相同"
 * 必须成立；反过来"语义不同 ⇒ 字节不同"同样重要，否则不同请求会被判成同一次调用。
 */
import { describe, expect, it } from "vitest";

import { canonicalDigest, canonicalJson } from "../src/canonical.ts";

describe("canonicalJson", () => {
  it("递归排序键，嵌套对象同样处理", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
  });

  it("键序不影响结果", () => {
    expect(canonicalJson({ a: 1, b: 2 })).toBe(canonicalJson({ b: 2, a: 1 }));
  });

  it("整数形式的键按 Python sort_keys 的规则排序（字符串码点序，不按数值）", () => {
    // Python：sorted(["10", "9"]) == ["10", "9"]（'1' < '9'），不会因为长得像数字就按数值比。
    expect(canonicalJson({ 9: "nine", 10: "ten" })).toBe('{"10":"ten","9":"nine"}');
  });

  it("数组顺序保持不变", () => {
    expect(canonicalJson([3, 1, 2])).toBe("[3,1,2]");
    expect(canonicalJson({ rows: [{ b: 1, a: 2 }] })).toBe('{"rows":[{"a":2,"b":1}]}');
  });

  it("非 ASCII 字符原样输出（对应 ensure_ascii=False）", () => {
    expect(canonicalJson({ 区域: "华南" })).toBe('{"区域":"华南"}');
  });

  it("键按码点排序，不是按 UTF-16 码元", () => {
    // U+FFFD（替换字符）与 U+1F600（😀）：按码点 😀 更大，按 UTF-16 码元
    // 😀 的代理项 0xD83D 比 0xFFFD 小，顺序会反过来。
    const astral = "\u{1F600}";
    const bmp = "�";

    expect(canonicalJson({ [astral]: 1, [bmp]: 2 })).toBe(`{"${bmp}":2,"${astral}":1}`);
  });

  // ---- __proto__ 不能丢 ----

  it("__proto__ 作为普通键被序列化（不能用普通对象当容器）", () => {
    // 普通对象上 obj["__proto__"] = v 会走 setter，改的是原型，
    // 这个键在 JSON.stringify 里直接消失——两个不同的请求会得到同一个指纹。
    const value: unknown = JSON.parse('{"__proto__":{"x":1},"a":2}');

    expect(canonicalJson(value)).toBe('{"__proto__":{"x":1},"a":2}');
  });

  it("__proto__ 里内容不同，指纹必须不同", () => {
    const left: unknown = JSON.parse('{"__proto__":{"x":1}}');
    const right: unknown = JSON.parse('{"__proto__":{"x":2}}');

    expect(canonicalDigest(left)).not.toBe(canonicalDigest(right));
  });

  it("多层嵌套里的 __proto__ 同样保留", () => {
    const value: unknown = JSON.parse('{"outer":{"__proto__":{"x":1}}}');

    expect(canonicalJson(value)).toBe('{"outer":{"__proto__":{"x":1}}}');
  });

  it("constructor 与 toString 作为键也原样保留", () => {
    const value: unknown = JSON.parse('{"constructor":1,"toString":2,"hasOwnProperty":3}');

    expect(canonicalJson(value)).toBe('{"constructor":1,"hasOwnProperty":3,"toString":2}');
  });

  // ---- D-19：会塌缩或产出非法 JSON 的值一律报错 ----

  it("D-19 非普通对象（Date / Map / Set / 类实例）报错，而不是塌缩成 {}", () => {
    // JSON.stringify 对它们都输出 {}，不同的值会得到同一个指纹。
    class Money {
      readonly amount = 1;
    }

    for (const value of [new Date(0), new Map([["a", 1]]), new Set([1]), new Money()]) {
      expect(() => canonicalJson({ v: value }), value.constructor.name).toThrow(TypeError);
    }
  });

  it("D-19 稀疏数组报错，而不是输出非法 JSON", () => {
    // 构造稀疏数组而不用字面量写法，避免依赖 no-sparse-arrays 这条 lint 规则的开关
    const sparse = [1, 2, 3];
    delete (sparse as unknown as Record<string, unknown>)["1"];
    expect(1 in sparse).toBe(false);

    expect(() => canonicalJson(sparse)).toThrow(TypeError);
  });

  it("D-19 Object.create(null) 的对象仍然可以序列化", () => {
    const bare = Object.assign(Object.create(null) as Record<string, unknown>, { b: 1, a: 2 });

    expect(canonicalJson(bare)).toBe('{"a":2,"b":1}');
  });

  it("D-19 undefined / 函数 / bigint 报错，而不是静默丢键", () => {
    for (const value of [undefined, () => 1, 1n]) {
      expect(() => canonicalJson({ v: value }), typeof value).toThrow(TypeError);
    }
  });
});

describe("canonicalDigest", () => {
  it("同一个对象两次摘要相同", () => {
    expect(canonicalDigest({ a: 1, b: [2, 3] })).toBe(canonicalDigest({ b: [2, 3], a: 1 }));
  });

  it("值不同则摘要不同", () => {
    expect(canonicalDigest({ a: 1 })).not.toBe(canonicalDigest({ a: 2 }));
  });
});
