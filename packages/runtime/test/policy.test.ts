/**
 * 策略判定：默认拒绝、fail-closed、越权显式报错。
 *
 * 对应 poc-python-final:poc/src/portico_poc/policy.py。Python 侧没有单独的 policy 测试文件，
 * 这些断言散在 P01/P02 里（在 mock-legacy 的集成测试中被完整覆盖）；
 * 这里补的是策略函数本身的单元级断言，便于定位失败点。
 */
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { CapabilityContract, loadContract } from "@portico/contract";

import { authorize } from "../src/index.ts";
import { EXAMPLES, NOV_RANGE, actorFor, makeDirectory, makeIdp } from "./fixtures.ts";

function crmContract(): CapabilityContract {
  return loadContract(join(EXAMPLES, "crm.customer.update_note.json"));
}

function erpContract(): CapabilityContract {
  return loadContract(join(EXAMPLES, "erp.order.search.json"));
}

describe("policy.authorize", () => {
  it("缺平台权限点：拒绝并说明缺什么", () => {
    const directory = makeDirectory();
    const actor = actorFor(makeIdp(directory), "U-1003");

    const decision = authorize(actor, crmContract(), {});

    expect(decision.allowed).toBe(false);
    expect(decision.denied).toBe(true);
    expect(decision.reason).toContain("crm.customer.write");
  });

  it("缺附加权限点：合取式授权，缺一个就不行", () => {
    const directory = makeDirectory();
    directory.defineRole("crm_write_only", { permissions: ["crm.customer.write"] });
    directory.registerSubject("U-2001", { displayName: "只有写权限", orgId: "org-demo" });
    directory.assign("U-2001", "crm_write_only");

    const decision = authorize(directory.resolve("U-2001"), crmContract(), {});

    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain("crm.customer.read");
  });

  it("维度范围为空：fail-closed 拒绝，不退化成全量", () => {
    const directory = makeDirectory();
    directory.defineRole("naked_reader", { permissions: ["erp.order.read"], scope: {} });
    directory.registerSubject("U-3001", { displayName: "无数据归属", orgId: "org-demo" });
    directory.assign("U-3001", "naked_reader");

    const decision = authorize(directory.resolve("U-3001"), erpContract(), NOV_RANGE);

    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain("fail-closed");
  });

  it("显式请求越权范围：拒绝并列出越权值，不静默缩小", () => {
    const directory = makeDirectory();
    const actor = actorFor(makeIdp(directory), "U-1001");

    const decision = authorize(actor, erpContract(), { ...NOV_RANGE, region: "north-china" });

    expect(decision.allowed).toBe(false);
    // M-1（§17）：reason 只说"哪个维度越界"，**不写入参取值**——
    // policy 跑在 validateInput 之前，那些值是模型原样给的、未经校验，
    // 却会被原样写进审计并回给调用方。
    expect(decision.reason).toContain("超出授权范围");
    expect(decision.reason).toContain("region");
    expect(decision.reason).not.toContain("north-china");
    expect(decision.reason).not.toContain("south-china");
  });

  it("允许时带上各维度的范围（供适配器做第二层过滤）", () => {
    const directory = makeDirectory();
    const actor = actorFor(makeIdp(directory), "U-1001");

    const decision = authorize(actor, erpContract(), NOV_RANGE);

    expect(decision.allowed).toBe(true);
    expect(decision.reason).toBe("allow");
    expect(decision.effectiveParams).toEqual(NOV_RANGE);
    expect(decision.dataScope["region"]).toEqual(new Set(["south-china"]));
  });

  it("requires_data_scope 为 false 时不收紧范围", () => {
    const raw = crmContract().raw;
    const permission = raw["permission"] as Record<string, unknown>;
    const noScopeContract = new CapabilityContract({
      ...raw,
      permission: { ...permission, requires_data_scope: false },
    });
    const directory = makeDirectory();
    const actor = actorFor(makeIdp(directory), "U-1001");

    const decision = authorize(actor, noScopeContract, {});

    expect(decision.allowed).toBe(true);
    expect(decision.dataScope).toEqual({});
  });

  it("requires_data_scope 缺失时抛错，而不是当成 false 放行", () => {
    const raw = crmContract().raw;
    const permission = structuredClone(raw["permission"] as Record<string, unknown>);
    delete permission["requires_data_scope"];
    const broken = new CapabilityContract({ ...raw, permission });
    const directory = makeDirectory();
    const actor = actorFor(makeIdp(directory), "U-1001");

    expect(() => authorize(actor, broken, {})).toThrow(TypeError);
  });

  // ---- D-15：维度值的类型 ----

  it("D-15 维度值不是 string 或 string[] 时拒绝（不做 String() 强转）", () => {
    // policy 跑在入参校验之前，看到的是模型原样给的参数。旧实现用 String(value)
    // 强转：{toString: () => "south-china"} 这种对象就能命中授权值。
    const directory = makeDirectory();
    const actor = actorFor(makeIdp(directory), "U-1001");

    const bad: unknown[] = [
      123,
      true,
      null,
      { region: "south-china" },
      ["south-china", 42],
      { toString: () => "south-china" },
    ];

    for (const value of bad) {
      const decision = authorize(actor, erpContract(), { ...NOV_RANGE, region: value });
      expect(decision.allowed, JSON.stringify(String(value))).toBe(false);
    }
  });

  it("D-15 维度值是字符串数组且都在范围内时放行", () => {
    const directory = makeDirectory();
    const actor = actorFor(makeIdp(directory), "U-1001");

    const decision = authorize(actor, erpContract(), { ...NOV_RANGE, region: ["south-china"] });

    expect(decision.allowed).toBe(true);
  });

  it("D-15 维度值是空数组时拒绝（语义不明，不当成没传）", () => {
    // 当成"没传"的话，适配器会拿到一个空范围去过滤，结果是一条都不返回——
    // 用户会以为"查过了没数据"，比直接报错更糟。
    // 空字符串走另一条路（set 里是 ""，直接判越权），与 Python 的报错一致。
    const directory = makeDirectory();
    const actor = actorFor(makeIdp(directory), "U-1001");

    const emptyArray = authorize(actor, erpContract(), { ...NOV_RANGE, region: [] });
    expect(emptyArray.allowed).toBe(false);
    expect(emptyArray.reason).toContain("为空");

    const emptyString = authorize(actor, erpContract(), { ...NOV_RANGE, region: "" });
    expect(emptyString.allowed).toBe(false);
    expect(emptyString.reason).toContain("超出授权范围");
  });

  it("原型链上的同名属性不算「调用方传了这个维度」（用 Object.hasOwn 判断）", () => {
    // 用 in 判断会被原型链骗过：params 自己没写 region，但原型上有，
    // 就会被当成显式请求去校验——那是在替调用方编造参数。
    const directory = makeDirectory();
    const actor = actorFor(makeIdp(directory), "U-1001");
    const params = Object.assign(Object.create({ region: "north-china" }) as Record<string, unknown>, NOV_RANGE);

    expect("region" in params).toBe(true);
    expect(Object.hasOwn(params, "region")).toBe(false);

    const decision = authorize(actor, erpContract(), params);

    expect(decision.allowed).toBe(true);
    expect(decision.dataScope["region"]).toEqual(new Set(["south-china"]));
  });
});
