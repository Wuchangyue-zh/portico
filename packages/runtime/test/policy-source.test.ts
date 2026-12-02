/**
 * 策略来源（Console 设计 §4 / §5）：身份桥读来源、停用名单、定时刷新。
 */
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { CapabilityContract, loadContract } from "@portico/contract";

import {
  AdapterRegistry,
  CapabilityRegistry,
  GroupPolicy,
  IdentityBridge,
  LocalGateway,
  MESSAGE_CAPABILITY_DISABLED,
  MESSAGE_SUBJECT_DISABLED,
  MemoryAuditSink,
  PolicyGuard,
  RefreshingPolicySource,
  StaticPolicySource,
  ValidationError,
  codePolicySet,
  policySourceModeFromEnv,
  type PolicyLoader,
  type PolicySet,
} from "../src/index.ts";
import { EXAMPLES, NOV_RANGE } from "./fixtures.ts";

const SOUTH = new GroupPolicy({
  permissions: ["erp.order.read"],
  scope: { region: ["south-china"] },
});
const NORTH = new GroupPolicy({
  permissions: ["erp.order.read"],
  scope: { region: ["north-china"] },
});

function dbSet(overrides: Partial<PolicySet> = {}): PolicySet {
  return {
    revision: 1,
    authoritative: true,
    groups: new Map([
      ["sales-south", SOUTH],
      ["sales-north", NORTH],
    ]),
    subjects: new Map([
      ["U-1001", { displayName: "张三", status: "active" as const }],
      ["U-1002", { displayName: "李四", status: "disabled" as const }],
    ]),
    accounts: new Map([["wecom:zhangsan", "U-1001"]]),
    memberships: new Map([
      ["U-1001", new Set(["sales-south"])],
      ["U-1002", new Set(["sales-south"])],
    ]),
    disabledCapabilities: new Map(),
    ...overrides,
  };
}

const caller = (subjectId: string, groups: string[] = []) => ({
  subjectId,
  displayName: subjectId,
  groups: new Set(groups),
});

describe("policySourceModeFromEnv", () => {
  it("缺省与 code → code；db → db；其他值报错", () => {
    expect(policySourceModeFromEnv({})).toBe("code");
    expect(policySourceModeFromEnv({ PORTICO_POLICY_SOURCE: "code" })).toBe("code");
    expect(policySourceModeFromEnv({ PORTICO_POLICY_SOURCE: "db" })).toBe("db");
    expect(() => policySourceModeFromEnv({ PORTICO_POLICY_SOURCE: "file" })).toThrow(ValidationError);
  });
});

describe("IdentityBridge.fromSource", () => {
  it("db 模式：组成员关系只认库里的，调用方带来的组被忽略", () => {
    const bridge = IdentityBridge.fromSource(new StaticPolicySource(dbSet()), { orgId: "org-demo" });
    // 断言里自称属于华北组：不算数
    const actor = bridge.resolveCaller(caller("U-1001", ["sales-north"]));
    expect([...actor.scopeOf("region")]).toEqual(["south-china"]);
    expect([...actor.roles]).toEqual(["sales-south"]);
  });

  it("db 模式：库里没有的员工拿不到任何权限", () => {
    const bridge = IdentityBridge.fromSource(new StaticPolicySource(dbSet()), { orgId: "org-demo" });
    const actor = bridge.resolveCaller(caller("U-9999", ["sales-south"]));
    expect(actor.permissions.size).toBe(0);
  });

  it("code 模式的来源：用调用方带来的组（与旧行为一致）", () => {
    const bridge = IdentityBridge.fromSource(
      new StaticPolicySource(codePolicySet({ "sales-north": NORTH })),
      { orgId: "org-demo" },
    );
    expect([...bridge.resolveCaller(caller("U-1", ["sales-north"])).scopeOf("region")]).toEqual(["north-china"]);
  });

  it("来源替换后，下一次 resolve 立即用新策略；反向探针：替换前仍是旧的", () => {
    const source = new StaticPolicySource(dbSet());
    const bridge = IdentityBridge.fromSource(source, { orgId: "org-demo" });
    expect(bridge.resolveCaller(caller("U-1001")).permissions.has("erp.order.read")).toBe(true);
    source.replace(dbSet({ memberships: new Map() }));
    expect(bridge.resolveCaller(caller("U-1001")).permissions.size).toBe(0);
  });

  it("来源模式下不能 setGroupPolicy", () => {
    const bridge = IdentityBridge.fromSource(new StaticPolicySource(dbSet()), { orgId: "org-demo" });
    expect(() => {
      bridge.setGroupPolicy("x", SOUTH);
    }).toThrow(/外部来源/);
  });
});

function makeGateway(source: StaticPolicySource): {
  gateway: LocalGateway;
  audit: MemoryAuditSink;
  bridge: IdentityBridge;
  calls: { count: number };
} {
  const registry = new CapabilityRegistry();
  registry.registerAll([loadContract(join(EXAMPLES, "erp.order.search.json"))], { publish: true });
  const calls = { count: 0 };
  const adapters = new AdapterRegistry();
  adapters.register({
    ref: "adapter://erp/rest-v2",
    execute: () => {
      calls.count += 1;
      return Promise.resolve({ rows: [], total: 0 });
    },
  });
  const audit = new MemoryAuditSink();
  const gateway = new LocalGateway(registry, adapters, audit, undefined, {
    accessGuard: new PolicyGuard(source),
  });
  return { gateway, audit, bridge: IdentityBridge.fromSource(source, { orgId: "org-demo" }), calls };
}

describe("停用名单（PolicyGuard + 网关）", () => {
  const PARAMS = { ...NOV_RANGE, region: "south-china" };
  const ERP = "erp.order.search";

  it("在职员工正常放行", async () => {
    const { gateway, bridge, calls } = makeGateway(new StaticPolicySource(dbSet()));
    const result = await gateway.invoke(bridge.resolveCaller(caller("U-1001")), ERP, PARAMS);
    expect(result.status).toBe("succeeded");
    expect(calls.count).toBe(1);
  });

  it("停用员工：即使组权限还在也拒绝，审计记 SUBJECT_DISABLED，适配器没被调用", async () => {
    const { gateway, audit, bridge, calls } = makeGateway(new StaticPolicySource(dbSet()));
    await expect(gateway.invoke(bridge.resolveCaller(caller("U-1002")), ERP, PARAMS)).rejects.toThrow(
      MESSAGE_SUBJECT_DISABLED,
    );
    expect(calls.count).toBe(0);
    expect(audit.events.at(-1)).toMatchObject({ reasonCode: "SUBJECT_DISABLED", decision: "deny" });
    expect(gateway.discover(bridge.resolveCaller(caller("U-1002")))).toEqual([]);
  });

  it("停用能力：拒绝并审计 CAPABILITY_DISABLED，发现列表里也看不到", async () => {
    const source = new StaticPolicySource(dbSet({ disabledCapabilities: new Map([[ERP, "上游维护"]]) }));
    const { gateway, audit, bridge } = makeGateway(source);
    const actor = bridge.resolveCaller(caller("U-1001"));
    await expect(gateway.invoke(actor, ERP, PARAMS)).rejects.toThrow(MESSAGE_CAPABILITY_DISABLED);
    expect(audit.events.at(-1)).toMatchObject({ reasonCode: "CAPABILITY_DISABLED" });
    expect(gateway.discover(actor)).toEqual([]);
  });

  it("恢复后立即放行（反向探针）", async () => {
    const source = new StaticPolicySource(dbSet({ disabledCapabilities: new Map([[ERP, "x"]]) }));
    const { gateway, bridge } = makeGateway(source);
    source.replace(dbSet());
    const result = await gateway.invoke(bridge.resolveCaller(caller("U-1001")), ERP, PARAMS);
    expect(result.status).toBe("succeeded");
  });

  it("code 模式（非 authoritative）：不检查员工登记", async () => {
    const source = new StaticPolicySource(codePolicySet({ "sales-south": SOUTH }));
    const { gateway, bridge } = makeGateway(source);
    const result = await gateway.invoke(bridge.resolveCaller(caller("U-anyone", ["sales-south"])), ERP, PARAMS);
    expect(result.status).toBe("succeeded");
  });

  it("停用的能力不会让契约里不可用的能力变得可用（只收紧）", () => {
    const registry = new CapabilityRegistry();
    const raw = loadContract(join(EXAMPLES, "erp.order.search.json")).raw;
    registry.register(new CapabilityContract({ ...raw, status: "draft" }));
    const bridge = IdentityBridge.fromSource(new StaticPolicySource(dbSet()), { orgId: "org-demo" });
    expect(registry.discover(bridge.resolveCaller(caller("U-1001")))).toEqual([]);
  });
});

class FakeLoader implements PolicyLoader {
  current: PolicySet = dbSet();
  loads = 0;
  revisions = 0;
  failRevision = false;
  failLoad = false;

  revision(): Promise<number> {
    this.revisions += 1;
    return this.failRevision ? Promise.reject(new Error("连接断开")) : Promise.resolve(this.current.revision);
  }

  load(): Promise<PolicySet> {
    this.loads += 1;
    return this.failLoad ? Promise.reject(new Error("连接断开")) : Promise.resolve(this.current);
  }
}

describe("RefreshingPolicySource", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("冷启动加载失败：直接抛错（fail-closed，不在没有策略的状态下启动）", async () => {
    const loader = new FakeLoader();
    loader.failLoad = true;
    await expect(RefreshingPolicySource.start(loader)).rejects.toThrow("连接断开");
  });

  it("版本号没变：不重载；变了：重载", async () => {
    const loader = new FakeLoader();
    const source = await RefreshingPolicySource.start(loader);
    expect(await source.refresh()).toBe(false);
    expect(loader.loads).toBe(1);
    loader.current = dbSet({ revision: 2, memberships: new Map() });
    expect(await source.refresh()).toBe(true);
    expect(source.current().revision).toBe(2);
    source.close();
  });

  it("刷新失败：沿用上一份策略、记日志、不抛错", async () => {
    const loader = new FakeLoader();
    const logs: string[] = [];
    const source = await RefreshingPolicySource.start(loader, { log: (line) => logs.push(line) });
    loader.failRevision = true;
    expect(await source.refresh()).toBe(false);
    expect(source.current().revision).toBe(1);
    expect(logs.join("\n")).toContain("policy.refresh_failed");
    expect(logs.join("\n")).not.toContain("连接断开");
    source.close();
  });

  it("每 10 秒自动刷新：第 10 秒生效；反向探针：第 9 秒还没生效", async () => {
    vi.useFakeTimers();
    const loader = new FakeLoader();
    const source = await RefreshingPolicySource.start(loader);
    loader.current = dbSet({ revision: 2 });
    await vi.advanceTimersByTimeAsync(9_000);
    expect(source.current().revision).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(source.current().revision).toBe(2);
    source.close();
    // 关掉之后不再刷新
    loader.current = dbSet({ revision: 3 });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(source.current().revision).toBe(2);
  });

  it("并发刷新共享同一次加载", async () => {
    const loader = new FakeLoader();
    const source = await RefreshingPolicySource.start(loader);
    loader.current = dbSet({ revision: 2 });
    await Promise.all([source.refresh(), source.refresh(), source.refresh()]);
    expect(loader.loads).toBe(2);
    source.close();
  });

  it("刷新间隔不合规：拒绝", async () => {
    await expect(RefreshingPolicySource.start(new FakeLoader(), { intervalMs: 10 })).rejects.toThrow(ValidationError);
  });
});

describe("RefreshingPolicySource 心跳（R10-09）", () => {
  it("启动时与每个刷新周期都写心跳，带当前已加载的版本", async () => {
    const loader = new FakeLoader();
    const beats: number[] = [];
    const source = await RefreshingPolicySource.start(loader, {
      heartbeat: (revision) => {
        beats.push(revision);
        return Promise.resolve();
      },
    });
    expect(beats).toEqual([1]);
    await source.refresh();
    loader.current = dbSet({ revision: 2 });
    await source.refresh();
    expect(beats).toEqual([1, 1, 2]);
    source.close();
  });

  it("心跳失败：只记日志，策略照常刷新", async () => {
    const loader = new FakeLoader();
    const logs: string[] = [];
    const source = await RefreshingPolicySource.start(loader, {
      log: (line) => logs.push(line),
      heartbeat: () => Promise.reject(new Error("心跳表不可写")),
    });
    loader.current = dbSet({ revision: 2 });
    expect(await source.refresh()).toBe(true);
    expect(source.current().revision).toBe(2);
    expect(logs.join("\n")).toContain("policy.heartbeat_failed");
    expect(logs.join("\n")).not.toContain("心跳表不可写");
    source.close();
  });

  it("加载失败的周期不写心跳（反向探针：只有确实拿到策略才报告版本）", async () => {
    const loader = new FakeLoader();
    const beats: number[] = [];
    const source = await RefreshingPolicySource.start(loader, {
      heartbeat: (revision) => {
        beats.push(revision);
        return Promise.resolve();
      },
    });
    loader.failRevision = true;
    await source.refresh();
    expect(beats).toEqual([1]);
    source.close();
  });
});
