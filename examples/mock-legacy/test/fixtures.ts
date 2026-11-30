/**
 * mock-legacy 测试的共享夹具。
 *
 * 组织目录、账号、密钥与查询区间来自 @portico/runtime 的 test-support 子路径，与
 * packages/runtime/test/fixtures.ts 同一份来源（第 5 步遗留项：早先是复制两份）。
 * 这个包只补"mock 适配器 + 网关"的接线——依赖 mock 的集成测试必须放在本包，
 * 否则 runtime 会反过来依赖 @portico/mock-legacy，形成包之间的循环依赖。
 */
import {
  EXAMPLES,
  NOV_RANGE,
  REPO_ROOT,
  SECRET,
  makeDirectory,
  makeRegistry,
} from "@portico/runtime/test-support";

import {
  AdapterRegistry,
  Auditor,
  IdentityProvider,
  LocalGateway,
} from "@portico/runtime";
import type { Actor } from "@portico/runtime";

import { MockCrmAdapter } from "../src/crm.ts";
import { MockErpAdapter } from "../src/erp.ts";

export { EXAMPLES, NOV_RANGE, REPO_ROOT, SECRET, makeDirectory, makeRegistry };

export interface World {
  readonly directory: ReturnType<typeof makeDirectory>;
  readonly idp: IdentityProvider;
  readonly registry: ReturnType<typeof makeRegistry>;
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
