/**
 * C3 的纯逻辑：差异、矩阵标红、草稿，以及**授权模拟与真实网关结论一致**（不需要数据库）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { buildDemoRegistry, createDemoApp } from "@portico/mock-legacy";
import { LocalGateway, StaticPolicySource } from "@portico/runtime";

import {
  DRAFT_TTL_MS,
  DraftStore,
  diffPolicy,
  groupWarnings,
  latestContracts,
  parsePolicyFile,
  policyFileToSet,
  simulate,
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

  it("模拟不调用适配器：写操作模拟之后，CRM 版本号不变", async () => {
    const set = policyFileToSet(base, 1);
    const registry = buildDemoRegistry();
    for (let index = 0; index < 3; index += 1) {
      expect(simulate(set, registry, "org-demo", "U-1001", CRM, { customer_id: "C-1001", note: "x", expected_version: 3 }).allowed).toBe(true);
    }
    // 模拟之后真调一次：expected_version 仍然是 3 才能成功，说明模拟没有写过
    const app = createDemoApp({ gatewaySecret: "x".repeat(32), policy: new StaticPolicySource(set) });
    const actor = app.bridge.resolveCaller({ subjectId: "U-1001", displayName: "U-1001", groups: new Set() });
    const result = await app.call(actor, CRM, { customer_id: "C-1001", note: "x", expected_version: 3 }, { idempotencyKey: "after-sim" });
    expect(result.status).toBe("succeeded");
  });

  it("不带入参：只判断能不能用与范围", () => {
    const result = simulate(policyFileToSet(base, 1), buildDemoRegistry(), "org-demo", "U-1001", ERP, null);
    expect(result.allowed).toBe(true);
    expect(result.scope["region"]).toEqual(["south-china"]);
    expect(result.notes.join("")).toContain("没有做入参校验");
  });
});
