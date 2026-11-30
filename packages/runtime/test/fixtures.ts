/**
 * runtime 测试的共享夹具。
 *
 * 对应 poc/tests/conftest.py 里不依赖 mock 适配器的那一半：同一组角色与账号、
 * 同一个 SECRET、同一个 NOV_RANGE。依赖 MockErpAdapter / MockCrmAdapter 的集成
 * 测试在 examples/mock-legacy/test，那边的夹具是同一份（避免 runtime ↔ mock 循环依赖）。
 */
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { loadContracts } from "@portico/contract";

import { CapabilityRegistry, Directory, IdentityProvider } from "../src/index.ts";
import type { Actor } from "../src/index.ts";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const EXAMPLES = join(REPO_ROOT, "specs", "examples");

export const SECRET = "poc-only-not-a-real-key";

export const NOV_RANGE: Readonly<Record<string, string>> = {
  start_date: "2026-11-01",
  end_date: "2026-11-22",
};

/** 刻意把"两个销售 + 一个无 CRM 权限的实习生"设成固定角色，P0x 结论之间才可比。 */
export function makeDirectory(): Directory {
  const directory = new Directory();

  directory.defineRole("sales_south", {
    permissions: ["erp.order.read", "crm.customer.read", "crm.customer.write"],
    scope: { region: ["south-china"], customer_owner: ["U-1001"] },
  });
  directory.defineRole("sales_north", {
    permissions: ["erp.order.read", "crm.customer.read", "crm.customer.write"],
    scope: { region: ["north-china"], customer_owner: ["U-1002"] },
  });
  directory.defineRole("intern_readonly", {
    permissions: ["erp.order.read"],
    scope: { region: ["south-china"] },
  });
  // 只读角色，用于验证"多给一个角色不会意外放宽写权限"
  directory.defineRole("report_viewer", {
    permissions: ["erp.report.read"],
    scope: { region: ["south-china"] },
  });

  directory.registerSubject("U-1001", { displayName: "华南销售", orgId: "org-demo" });
  directory.registerSubject("U-1002", { displayName: "华北销售", orgId: "org-demo" });
  directory.registerSubject("U-1003", { displayName: "只读实习生", orgId: "org-demo" });

  directory.assign("U-1001", "sales_south");
  directory.assign("U-1002", "sales_north");
  directory.assign("U-1003", "intern_readonly");

  return directory;
}

export function makeIdp(directory: Directory = makeDirectory()): IdentityProvider {
  return new IdentityProvider(directory, SECRET);
}

export function makeRegistry(): CapabilityRegistry {
  const registry = new CapabilityRegistry();
  registry.registerAll(
    loadContracts([
      join(EXAMPLES, "erp.order.search.json"),
      join(EXAMPLES, "crm.customer.update_note.json"),
    ]),
    { publish: true },
  );
  return registry;
}

export function actorFor(idp: IdentityProvider, subjectId: string): Actor {
  return idp.authenticate(idp.issue(subjectId));
}
