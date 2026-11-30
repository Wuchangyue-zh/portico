/**
 * 共享夹具自身的守卫。
 *
 * 这份快照就是"runtime 与 mock-legacy 两侧用的是同一组主体"的证据：
 * 谁改动了角色、权限或数据范围，这里都会红，而不是等到某个 P0x 测试
 * 因为前提变了而莫名失败。
 */
import { describe, expect, it } from "vitest";

import { SECRET, makeDirectory, makeIdp, makeRegistry, orgSnapshot } from "../src/testing/fixtures.ts";

describe("共享夹具", () => {
  it("组织快照未变（角色、权限、数据范围）", () => {
    expect(orgSnapshot()).toEqual({
      subjects: [
        {
          subject_id: "U-1001",
          display_name: "华南销售",
          org_id: "org-demo",
          roles: ["sales_south"],
          permissions: ["crm.customer.read", "crm.customer.write", "erp.order.read"],
          scope: {
            customer_owner: ["U-1001"],
            region: ["south-china"],
          },
        },
        {
          subject_id: "U-1002",
          display_name: "华北销售",
          org_id: "org-demo",
          roles: ["sales_north"],
          permissions: ["crm.customer.read", "crm.customer.write", "erp.order.read"],
          scope: {
            customer_owner: ["U-1002"],
            region: ["north-china"],
          },
        },
        {
          subject_id: "U-1003",
          display_name: "只读实习生",
          org_id: "org-demo",
          roles: ["intern_readonly"],
          permissions: ["erp.order.read"],
          scope: { region: ["south-china"] },
        },
        {
          subject_id: "probe-report",
          display_name: "探针",
          org_id: "org-demo",
          roles: ["report_viewer"],
          permissions: ["erp.report.read"],
          scope: { region: ["south-china"] },
        },
      ],
    });
  });

  it("实习生没有 CRM 写权限（P06 的前提）", () => {
    const actor = makeDirectory().resolve("U-1003");

    expect(actor.hasPermission("crm.customer.write")).toBe(false);
  });

  it("每次调用返回全新实例，测试之间不会互相污染", () => {
    const first = makeDirectory();
    const second = makeDirectory();
    first.assign("U-1001", "report_viewer");

    expect(first.resolve("U-1001").hasPermission("erp.report.read")).toBe(true);
    expect(second.resolve("U-1001").hasPermission("erp.report.read")).toBe(false);
  });

  it("SECRET 与令牌互认一致", () => {
    const idp = makeIdp();

    expect(SECRET).toBe("poc-only-not-a-real-key");
    expect(idp.authenticate(idp.issue("U-1001")).subjectId).toBe("U-1001");
  });

  it("注册中心返回两个已发布能力", () => {
    const visible = makeRegistry().discover(makeDirectory().resolve("U-1001"));

    expect(visible.map((summary) => summary.capability_id)).toEqual([
      "crm.customer.update_note",
      "erp.order.search",
    ]);
  });
});
