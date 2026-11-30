/**
 * mock-legacy 测试的共享夹具。
 *
 * 对应 poc/tests/conftest.py：同一组角色与账号、同一个 SECRET、同一个 NOV_RANGE。
 * 依赖 mock 适配器的集成测试必须放在本包里——若放到 runtime 的测试里，
 * runtime 就会反过来依赖 @portico/mock-legacy，形成包之间的循环依赖。
 *
 * 与 packages/runtime/test/fixtures.ts 的目录/角色部分刻意保持一致；
 * runtime 不能依赖本包，所以这份重复是有意为之。
 */
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { loadContracts } from "@portico/contract";

import {
  AdapterRegistry,
  Auditor,
  CapabilityRegistry,
  Directory,
  IdentityProvider,
  LocalGateway,
} from "@portico/runtime";
import type { Actor } from "@portico/runtime";

import { MockCrmAdapter } from "../src/crm.ts";
import { MockErpAdapter } from "../src/erp.ts";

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

export interface World {
  readonly directory: Directory;
  readonly idp: IdentityProvider;
  readonly registry: CapabilityRegistry;
  readonly erp: MockErpAdapter;
  readonly crm: MockCrmAdapter;
  readonly adapters: AdapterRegistry;
  readonly gateway: LocalGateway;
  readonly actorSouth: Actor;
  readonly actorNorth: Actor;
  readonly actorIntern: Actor;
}

/** 等价于 conftest.py 里的一组 fixture：每个用例拿到的都是全新实例。 */
export function makeWorld(): World {
  const directory = makeDirectory();
  const idp = new IdentityProvider(directory, SECRET);
  const registry = makeRegistry();
  const erp = new MockErpAdapter();
  const crm = new MockCrmAdapter();

  const adapters = new AdapterRegistry();
  adapters.register(erp);
  adapters.register(crm);

  return {
    directory,
    idp,
    registry,
    erp,
    crm,
    adapters,
    gateway: new LocalGateway(registry, adapters, new Auditor()),
    actorSouth: idp.authenticate(idp.issue("U-1001")),
    actorNorth: idp.authenticate(idp.issue("U-1002")),
    actorIntern: idp.authenticate(idp.issue("U-1003")),
  };
}
