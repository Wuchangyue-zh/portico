/**
 * P02 阻断项：多角色/多 Profile 叠加不能意外放宽权限（目录与注册中心部分）。
 *
 * 依赖网关与 mock 适配器的用例（数据范围并集）在
 * examples/mock-legacy/test/p02_no_privilege_accumulation.test.ts。
 * 对应 poc-python-final:poc/tests/test_p02_no_privilege_accumulation.py。
 */
import { describe, expect, it } from "vitest";

import { makeDirectory, makeRegistry } from "./fixtures.ts";

describe("test_p02_no_privilege_accumulation.py", () => {
  it("test_union_does_not_conjure_missing_permissions", () => {
    // 叠加角色后，有效权限仍是显式授予的并集，不会"长"出没人给过的权限。
    const directory = makeDirectory();
    const before = directory.resolve("U-1001");
    expect(before.hasPermission("crm.customer.delete")).toBe(false);

    directory.assign("U-1001", "report_viewer");
    const after = directory.resolve("U-1001");

    expect(new Set([...before.permissions, "erp.report.read"])).toEqual(new Set(after.permissions));
    expect(after.hasPermission("crm.customer.delete")).toBe(false);
  });

  it("test_adding_readonly_role_keeps_write_capability_unchanged", () => {
    // 加一个只读角色，可发现的能力集合不变（没有能力用到那个新权限点）。
    const directory = makeDirectory();
    const registry = makeRegistry();
    const visibleBefore = registry.discover(directory.resolve("U-1001"));

    directory.assign("U-1001", "report_viewer");
    const visibleAfter = registry.discover(directory.resolve("U-1001"));

    expect(visibleBefore.map((summary) => summary.capability_id)).toEqual(
      visibleAfter.map((summary) => summary.capability_id),
    );
  });

  it("test_write_capability_requires_all_additional_grants", () => {
    // additional_grants 是合取：缺任一权限点，写能力就不可见。
    const directory = makeDirectory();
    const registry = makeRegistry();

    directory.defineRole("crm_write_only", { permissions: ["crm.customer.write"] });
    directory.registerSubject("U-2001", { displayName: "只有写权限的人", orgId: "org-demo" });
    directory.assign("U-2001", "crm_write_only");

    const visible = registry.discover(directory.resolve("U-2001"));

    // crm.customer.update_note 还要求 crm.customer.read，此人没有，所以不可见
    expect(visible.map((summary) => summary.capability_id)).not.toContain(
      "crm.customer.update_note",
    );
  });

  it("test_no_scope_means_no_discovery", () => {
    // 有权限点但没有任何数据范围，必须看不见能力（fail-closed）。
    const directory = makeDirectory();
    const registry = makeRegistry();

    directory.defineRole("naked_reader", { permissions: ["erp.order.read"], scope: {} });
    directory.registerSubject("U-3001", { displayName: "无数据归属", orgId: "org-demo" });
    directory.assign("U-3001", "naked_reader");

    const visible = registry.discover(directory.resolve("U-3001"));

    expect(visible.map((summary) => summary.capability_id)).not.toContain("erp.order.search");
  });
});
