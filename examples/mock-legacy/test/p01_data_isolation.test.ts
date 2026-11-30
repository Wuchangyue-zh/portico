/**
 * P01 阻断项：两名员工调用同一能力，只能看到各自范围内的数据。
 *
 * 这是整个项目最核心的断言。如果这条不成立，产品就没有存在意义——
 * 员工会看到一个"能跨系统问数"的假象，然后用它读到不该读的数据。
 *
 * 对应 poc-python-final:poc/tests/test_p01_data_isolation.py（4 项）。
 */
import { describe, expect, it } from "vitest";

import { Forbidden } from "@portico/runtime";

import { NOV_RANGE, makeWorld } from "./fixtures.ts";

interface Row {
  readonly order_id: string;
  readonly region: string;
}

function rowsOf(result: { readonly result: Readonly<Record<string, unknown>> }): Row[] {
  return result.result["rows"] as Row[];
}

describe("test_p01_data_isolation.py", () => {
  it("test_two_employees_same_capability_disjoint_data", async () => {
    // 同一 capability_id、同一参数、同一时间，两人拿到的数据必须互不重叠。
    const { gateway, actorSouth, actorNorth } = makeWorld();

    const resultSouth = await gateway.invoke(actorSouth, "erp.order.search", NOV_RANGE);
    const resultNorth = await gateway.invoke(actorNorth, "erp.order.search", NOV_RANGE);

    const rowsSouth = rowsOf(resultSouth);
    const rowsNorth = rowsOf(resultNorth);

    expect(rowsSouth.length).toBeGreaterThan(0); // 华南销售应该能看到数据，否则说明测试数据构造有误
    expect(rowsNorth.length).toBeGreaterThan(0); // 华北销售应该能看到数据

    expect(new Set(rowsSouth.map((row) => row.region))).toEqual(new Set(["south-china"]));
    expect(new Set(rowsNorth.map((row) => row.region))).toEqual(new Set(["north-china"]));

    const idsSouth = new Set(rowsSouth.map((row) => row.order_id));
    const idsNorth = new Set(rowsNorth.map((row) => row.order_id));
    const overlap = [...idsSouth].filter((id) => idsNorth.has(id));
    expect(overlap, "两名员工看到了重叠订单，数据隔离失效").toEqual([]);
  });

  it("test_no_access_to_third_region", async () => {
    // 没有任何人授权的区域（overseas）必须对所有人不可见。
    const { gateway, actorSouth, actorNorth } = makeWorld();

    for (const actor of [actorSouth, actorNorth]) {
      const rows = rowsOf(await gateway.invoke(actor, "erp.order.search", NOV_RANGE));
      expect(rows.some((row) => row.region === "overseas")).toBe(false);
    }
  });

  it("test_explicit_out_of_scope_region_is_rejected_not_silently_shrunk", async () => {
    // 越权显式请求要报错，不能静默缩减。
    // 静默缩减会让用户以为"查了华北但没数据"，比直接报错危险得多。
    const { gateway, actorSouth } = makeWorld();

    const error = await gateway
      .invoke(actorSouth, "erp.order.search", { ...NOV_RANGE, region: "north-china" })
      .catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(Forbidden);
    expect((error as Error).message).toContain("超出授权范围");
  });

  it("test_scope_is_derived_from_identity_not_from_params", async () => {
    // 不传 region 时，范围由身份决定，而不是"不传就等于全量"。
    const { gateway, actorSouth } = makeWorld();

    const payload = await gateway.invoke(actorSouth, "erp.order.search", NOV_RANGE);
    const rows = rowsOf(payload);
    const total = payload.result["total"] as number;

    expect(new Set(rows.map((row) => row.region))).toEqual(new Set(["south-china"]));
    expect(total).toBeGreaterThanOrEqual(rows.length);
  });
});
