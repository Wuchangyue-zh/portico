/**
 * C3 的纯逻辑：差异、矩阵标红、草稿，以及**授权模拟与真实网关结论一致**（不需要数据库）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { buildDemoRegistry, createDemoApp } from "@portico/mock-legacy";
import { CapabilityContract } from "@portico/contract";
import { LocalGateway, StaticPolicySource } from "@portico/runtime";

import {
  DRAFT_TTL_MS,
  DraftStore,
  diffPolicy,
  dimensionsOf,
  groupWarnings,
  latestContracts,
  parsePolicyFile,
  policyFileToSet,
  simulate,
  accountChanges,
  assessConsumers,
  policyFileToJson,
  type PolicyFile,
} from "../src/index.ts";

const DEMO = parsePolicyFile(
  JSON.parse(
    readFileSync(join(import.meta.dirname, "..", "..", "..", "examples", "mock-legacy", "policy.demo.json"), "utf8"),
  ),
);
const NOV = { start_date: "2026-11-01", end_date: "2026-11-22" };
const ERP = "erp.order.search";
const CRM = "crm.customer.update_note";

function withEmployee(policy: PolicyFile, subjectId: string, change: Partial<PolicyFile["employees"][number]>): PolicyFile {
  return {
    ...policy,
    employees: policy.employees.map((employee) => (employee.subjectId === subjectId ? { ...employee, ...change } : employee)),
  };
}

describe("diffPolicy", () => {
  it("相同策略：没有改动", () => {
    expect(diffPolicy(DEMO, DEMO)).toEqual({ changes: [], affectedSubjects: new Set() });
  });

  it("改员工的组：列出改动，只影响他本人", () => {
    const after = withEmployee(DEMO, "U-1001", { groups: ["portico-sales-north"] });
    const diff = diffPolicy(DEMO, after);
    expect(diff.changes).toEqual([
      "员工 U-1001：组 增加：portico-sales-north",
      "员工 U-1001：组 去掉：portico-sales-south",
    ]);
    expect([...diff.affectedSubjects]).toEqual(["U-1001"]);
  });

  it("改组的权限：组里的人都受影响", () => {
    const groups = new Map(DEMO.groups);
    const south = groups.get("portico-sales-south");
    if (south === undefined) {
      throw new Error("示例里缺 portico-sales-south");
    }
    groups.set("portico-sales-south", { ...south, permissions: ["erp.order.read"] });
    const diff = diffPolicy(DEMO, { ...DEMO, groups });
    expect(diff.changes.join("\n")).toContain("权限 去掉：crm.customer.read、crm.customer.write");
    expect([...diff.affectedSubjects]).toEqual(["U-1001"]);
  });

  it("停用能力：所有在职员工都受影响；员工从策略里消失按停用报告", () => {
    const after: PolicyFile = {
      ...DEMO,
      employees: DEMO.employees.filter((employee) => employee.subjectId !== "U-1003"),
      disabledCapabilities: new Map([[ERP, "维护"]]),
    };
    const diff = diffPolicy(DEMO, after);
    expect(diff.changes).toContain("员工 U-1003 不在新策略里：将被停用，并清空组与平台账号（不删除记录）");
    expect(diff.changes).toContain(`停用能力 ${ERP}（原因：维护）`);
    expect(diff.affectedSubjects.size).toBe(3);
  });
});

describe("groupWarnings（矩阵标红）", () => {
  const contracts = latestContracts(buildDemoRegistry());

  it("有权限但缺契约要求的维度：标红", () => {
    const warnings = groupWarnings({ description: "", permissions: ["erp.order.read"], scope: {} }, contracts);
    expect(warnings.map((warning) => warning.capabilityId)).toEqual([ERP]);
    expect(warnings[0]?.message).toContain("region");
  });

  it("维度齐全、或没有权限：不标红", () => {
    expect(groupWarnings({ description: "", permissions: ["erp.order.read"], scope: { region: ["south-china"] } }, contracts)).toEqual([]);
    expect(groupWarnings({ description: "", permissions: [], scope: {} }, contracts)).toEqual([]);
  });
});

describe("DraftStore", () => {
  const draft = {
    sessionHash: "s1",
    orgId: "org-demo",
    title: "t",
    action: "policy.test",
    baseRevision: 1,
    target: DEMO,
    diff: { changes: [], affectedSubjects: new Set<string>() },
    returnTo: "/",
  };

  it("只有创建它的会话拿得到；领取一次就作废；10 分钟过期", () => {
    const store = new DraftStore();
    const created = store.create(draft, 0);
    expect(store.get(created.id, "other", 0)).toBeNull();
    expect(store.get(created.id, "s1", DRAFT_TTL_MS - 1)?.id).toBe(created.id);
    expect(store.take(created.id, "s1", 1)?.id).toBe(created.id);
    expect(store.take(created.id, "s1", 1)).toBeNull();

    const late = store.create(draft, 0);
    expect(store.get(late.id, "s1", DRAFT_TTL_MS)).toBeNull();
  });
});

describe("授权模拟与真实网关结论一致", () => {
  // 在示例策略上：U-1002 停用；另有一份把 CRM 停用的策略
  const base = withEmployee(DEMO, "U-1002", { status: "disabled" });
  const crmOff: PolicyFile = { ...base, disabledCapabilities: new Map([[CRM, "维护"]]) };

  const cases: { name: string; policy: PolicyFile; subject: string; capability: string; params: Record<string, unknown> }[] = [
    { name: "华南查华南：放行", policy: base, subject: "U-1001", capability: ERP, params: { ...NOV, region: "south-china" } },
    { name: "华南查华北：越权", policy: base, subject: "U-1001", capability: ERP, params: { ...NOV, region: "north-china" } },
    { name: "入参不合法", policy: base, subject: "U-1001", capability: ERP, params: { ...NOV, page_size: "x" } },
    { name: "只读员工写 CRM：看不到能力", policy: base, subject: "U-1003", capability: CRM, params: { customer_id: "C-1001", note: "x", expected_version: 3 } },
    { name: "停用员工", policy: base, subject: "U-1002", capability: ERP, params: { ...NOV, region: "north-china" } },
    { name: "未登记员工", policy: base, subject: "U-9999", capability: ERP, params: { ...NOV, region: "south-china" } },
    { name: "能力被停用", policy: crmOff, subject: "U-1001", capability: CRM, params: { customer_id: "C-1001", note: "x", expected_version: 3 } },
    { name: "写操作放行", policy: base, subject: "U-1001", capability: CRM, params: { customer_id: "C-1001", note: "x", expected_version: 3 } },
  ];

  for (const testCase of cases) {
    it(testCase.name, async () => {
      const set = policyFileToSet(testCase.policy, 1);
      const registry = buildDemoRegistry();
      const simulated = simulate(set, registry, "org-demo", testCase.subject, testCase.capability, testCase.params);

      const app = createDemoApp({ gatewaySecret: "x".repeat(32), policy: new StaticPolicySource(set) });
      const actor = app.bridge.resolveCaller({ subjectId: testCase.subject, displayName: testCase.subject, groups: new Set() });
      let status = "error";
      try {
        status = (await app.call(actor, testCase.capability, testCase.params, { idempotencyKey: "sim-1" })).status;
      } catch {
        status = "denied";
      }
      const gateway = app.gateway;
      if (!(gateway instanceof LocalGateway)) {
        throw new Error("示例应用的网关应当是 LocalGateway");
      }
      const events = await gateway.auditor.list();
      const last = events.at(-1);

      expect(simulated.allowed, testCase.name).toBe(status === "succeeded");
      if (!simulated.allowed) {
        expect(simulated.reasonCode, testCase.name).toBe(last?.reasonCode);
      }
    });
  }

  it("模拟不调用适配器：policy-model.ts 不引用任何执行路径（静态检查，替换原来的空转测试）", () => {
    // 原测试新建了一个全新的 mock CRM 再断言 expected_version=3，无论模拟做了什么都会通过（第 10 轮复核测试有效性第 1 条）。
    // simulate() 不接收网关或适配器；这里锁住"它的源码里也拿不到"：不导入适配器 / 示例包，
    // 不调用 invoke / call / execute。有人把真实调用接进来，这条就会失败。
    const source = readFileSync(join(import.meta.dirname, "..", "src", "policy-model.ts"), "utf8");
    const code = source
      .split("\n")
      .filter((line) => !line.trim().startsWith("*") && !line.trim().startsWith("//"))
      .join("\n");
    expect(code).not.toMatch(/from "@portico\/mock-legacy"/);
    expect(code).not.toMatch(/AdapterRegistry|LocalGateway|createDemoApp/);
    expect(code).not.toMatch(/\.(invoke|call|execute)\(/);
  });

  it("不带入参：只判断能不能用与范围", () => {
    const result = simulate(policyFileToSet(base, 1), buildDemoRegistry(), "org-demo", "U-1001", ERP, null);
    expect(result.allowed).toBe(true);
    expect(result.scope["region"]).toEqual(["south-china"]);
    expect(result.notes.join("")).toContain("没有做入参校验");
  });
});

describe("R10-07：保留组名", () => {
  it("__proto__ / constructor / prototype 不能当组名", () => {
    for (const name of ["__proto__", "constructor", "prototype"]) {
      const raw = JSON.parse(`{"groups": {"${name}": {"permissions": ["erp.order.read"]}}}`) as unknown;
      expect(() => parsePolicyFile(raw), name).toThrow(/组名不合规/);
    }
  });

  it("policyFileToJson 输出的对象不受原型影响：序列化往返不丢组", () => {
    const json = policyFileToJson(DEMO);
    const again = parsePolicyFile(JSON.parse(JSON.stringify(json)));
    expect([...again.groups.keys()].sort()).toEqual([...DEMO.groups.keys()].sort());
  });
});

describe("R10-08：accountChanges", () => {
  it("改已有员工的平台账号会被识别；新增员工、移除员工不算", () => {
    const bound = withEmployee(DEMO, "U-1001", { accounts: { wecom: "zhangsan" } });
    expect(accountChanges(bound, withEmployee(bound, "U-1001", { accounts: { wecom: "admin-self" } }))).toEqual(["U-1001"]);
    expect(accountChanges(bound, withEmployee(bound, "U-1001", { name: "改名" }))).toEqual([]);
    const added: PolicyFile = {
      ...bound,
      employees: [...bound.employees, { subjectId: "U-2001", name: "新人", status: "active", groups: [], accounts: { wecom: "x" } }],
    };
    expect(accountChanges(bound, added)).toEqual([]);
    const removed: PolicyFile = { ...bound, employees: bound.employees.filter((employee) => employee.subjectId !== "U-1001") };
    expect(accountChanges(bound, removed)).toEqual([]);
  });
});

describe("R10-09：assessConsumers", () => {
  const status = (consumers: { consumer: string; revision: number; ageSeconds: number }[], revisionAgeSeconds: number | null = 120) => ({
    revision: 5,
    revisionAgeSeconds,
    consumers: consumers.map((consumer) => ({ instance: "host:1", ...consumer })),
  });

  it("Runtime 与机器人都在线且已是当前版本：ok", () => {
    const result = assessConsumers(status([
      { consumer: "runtime", revision: 5, ageSeconds: 3 },
      { consumer: "im-bot", revision: 5, ageSeconds: 4 },
    ]));
    expect(result.level).toBe("ok");
  });

  it("没有 Runtime 心跳（例如它在 code 模式）：警告", () => {
    const result = assessConsumers(status([{ consumer: "im-bot", revision: 5, ageSeconds: 3 }]));
    expect(result.level).toBe("warn");
    expect(result.lines.join("")).toContain("没有检测到 db 模式的 Runtime");
  });

  it("心跳过期：按离线处理", () => {
    expect(assessConsumers(status([{ consumer: "runtime", revision: 5, ageSeconds: 61 }])).level).toBe("warn");
  });

  it("落后：新版本写入 30 秒后还停在旧版本才警告；刚写入时不警告（反向探针）", () => {
    const lagging = [{ consumer: "runtime", revision: 4, ageSeconds: 3 }];
    expect(assessConsumers(status(lagging, 120)).level).toBe("warn");
    expect(assessConsumers(status(lagging, 5)).lines.join("")).not.toContain("还停在版本");
  });
});

describe("dimensionsOf", () => {
  it("只列 requires_data_scope=true 的契约声明的维度：范围由源系统决定的能力不进组表单", () => {
    const contracts = latestContracts(buildDemoRegistry());
    expect(dimensionsOf(contracts)).toEqual(["customer_owner", "region"]);
    const raw = JSON.parse(
      readFileSync(join(import.meta.dirname, "..", "..", "..", "specs", "examples", "crm.customer.update_note.json"), "utf8"),
    ) as Record<string, Record<string, unknown>>;
    const sourceDecided = new CapabilityContract({
      ...raw,
      capability_id: "kf.hospital.lookup",
      permission: { ...raw["permission"], requires_data_scope: false },
      data_scope: { ...raw["data_scope"], dimensions: ["hospital"] },
    });
    expect(dimensionsOf([...contracts, sourceDecided])).toEqual(["customer_owner", "region"]);
  });
});
