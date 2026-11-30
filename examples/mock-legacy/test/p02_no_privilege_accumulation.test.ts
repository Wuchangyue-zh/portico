/**
 * P02 阻断项：多角色/多 Profile 叠加不能意外放宽权限（需要网关与 mock 适配器的部分）。
 *
 * 纯目录/注册中心的用例在 packages/runtime/test/p02_no_privilege_accumulation.test.ts。
 * 对应 poc-python-final:poc/tests/test_p02_no_privilege_accumulation.py。
 */
import { describe, expect, it } from "vitest";

import { NOV_RANGE, makeWorld } from "./fixtures.ts";

interface Row {
  readonly region: string;
}

describe("test_p02_no_privilege_accumulation.py", () => {
  it("test_scope_union_across_roles_widens_only_where_granted", async () => {
    // 数据范围并集只在被显式授权的维度上扩展，不会漫延到其他维度。
    const { directory, gateway } = makeWorld();

    directory.defineRole("south_plus_overseas", {
      permissions: ["erp.order.read"],
      scope: { region: ["overseas"], customer_owner: ["U-9999"] },
    });
    directory.assign("U-1001", "south_plus_overseas");
    const actor = directory.resolve("U-1001");

    expect(actor.scopeOf("region")).toEqual(new Set(["south-china", "overseas"]));

    const payload = await gateway.invoke(actor, "erp.order.search", NOV_RANGE);
    const rows = payload.result["rows"] as Row[];
    expect(new Set(rows.map((row) => row.region))).toEqual(
      new Set(["south-china", "overseas"]),
    );

    // 客户归属维度也被扩展了，但那是显式授予的，属于预期行为
    expect(actor.scopeOf("customer_owner")).toEqual(new Set(["U-1001", "U-9999"]));
  });
});
