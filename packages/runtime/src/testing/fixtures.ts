/**
 * 仅测试与演示用的共享夹具（`@portico/runtime/test-support` 子路径导出）。
 *
 * 为什么需要共享：`test_p02` / `test_p04` 各拆成两半（身份层在 runtime、适配器层在
 * mock-legacy），两半必须用**同一组角色与账号**，否则"同一批测试名"就成了摆设。
 * 早先是复制两份 `makeDirectory`，靠评审肉眼比对。
 *
 * 为什么放在 runtime 而不是独立包：独立包会构成 workspace 环
 * （runtime 的 devDependencies 指向它，它又依赖 runtime），pnpm 会持续告警，
 * 拓扑排序也不确定。放进 runtime 的 `src/testing/` 后，依赖方向只剩
 * mock-legacy → runtime 一条，环消失。
 *
 * 约束：
 *   - 只有测试与演示脚本可以导入这个子路径，runtime 自己的 `src/` 不引用它；
 *   - 包是 private，且它不在任何包的生产依赖里；
 *   - 只放"固定不变的对照基准"，不放断言逻辑。
 */
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { loadContracts } from "@portico/contract";

import { Directory, IdentityProvider } from "../identity.ts";
import { CapabilityRegistry } from "../registry.ts";


/** packages/runtime/src/testing → src → runtime → packages → 仓库根（四层）。 */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
export const EXAMPLES = join(REPO_ROOT, "specs", "examples");

/** 与 poc-python-final:poc/tests/conftest.py 的 SECRET 相同。 */
export const SECRET = "poc-only-not-a-real-key";

/** 与 poc-python-final:poc/tests/conftest.py 的 NOV_RANGE 相同。 */
export const NOV_RANGE: Readonly<Record<string, string>> = {
  start_date: "2026-11-01",
  end_date: "2026-11-22",
};

export const SUBJECT_SOUTH = "U-1001";
export const SUBJECT_NORTH = "U-1002";
export const SUBJECT_INTERN = "U-1003";

/**
 * 刻意把"两个销售 + 一个无 CRM 权限的实习生"设成固定角色，
 * 后面所有 P0x 测试都用这同一组主体，结论之间才可比。
 */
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

  directory.registerSubject(SUBJECT_SOUTH, { displayName: "华南销售", orgId: "org-demo" });
  directory.registerSubject(SUBJECT_NORTH, { displayName: "华北销售", orgId: "org-demo" });
  directory.registerSubject(SUBJECT_INTERN, { displayName: "只读实习生", orgId: "org-demo" });

  directory.assign(SUBJECT_SOUTH, "sales_south");
  directory.assign(SUBJECT_NORTH, "sales_north");
  directory.assign(SUBJECT_INTERN, "intern_readonly");

  return directory;
}

export function makeIdp(directory: Directory = makeDirectory()): IdentityProvider {
  return new IdentityProvider(directory, SECRET);
}

/** 两个示例能力，已发布。与 conftest.py 的 registry 夹具一致。 */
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

/**
 * 夹具的规范快照。任何对角色、权限、范围的改动都会让这份快照变化，
 * 从而在 test-fixtures 自己的测试里暴露出来——这就是两边共用同一套主体的守卫。
 */
export function orgSnapshot(): Record<string, unknown> {
  const directory = makeDirectory();
  // report_viewer 平时不分配给任何人，单独挂到一个探针主体上，确保它也在快照里
  directory.registerSubject("probe-report", { displayName: "探针", orgId: "org-demo" });
  directory.assign("probe-report", "report_viewer");

  const describe = (subjectId: string): Record<string, unknown> => {
    const actor = directory.resolve(subjectId);
    return {
      subject_id: subjectId,
      display_name: actor.displayName,
      org_id: actor.orgId,
      roles: [...actor.roles].sort(),
      permissions: [...actor.permissions].sort(),
      scope: Object.fromEntries(
        Object.entries(actor.scope)
          .map(([dimension, values]) => [dimension, [...values].sort()] as const)
          .sort(([left], [right]) => (left < right ? -1 : 1)),
      ),
    };
  };

  return {
    subjects: [SUBJECT_SOUTH, SUBJECT_NORTH, SUBJECT_INTERN, "probe-report"].map(describe),
  };
}
