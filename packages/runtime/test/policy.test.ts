/**
 * 策略判定：默认拒绝、fail-closed、越权显式报错。
 *
 * 对应 poc/src/portico_poc/policy.py。Python 侧没有单独的 policy 测试文件，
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
    // Python 用 sorted(requested - allowed) 与 sorted(allowed) 的 repr 拼原因
    expect(decision.reason).toContain("超出授权范围");
    expect(decision.reason).toContain("north-china");
    expect(decision.reason).toContain("south-china");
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
});
