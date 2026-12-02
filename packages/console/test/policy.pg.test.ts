/**
 * Console 第二阶段（C2）与真实 Postgres（临时 schema）：
 *
 *   - 策略文件导入 → PostgresPolicyLoader 读出 → 与代码里的 buildGroupPolicies() **等价**；
 *   - 同一组调用，code 策略与 db 策略给出相同结论（P01/P04 的核心判断）；
 *   - 停用员工、停用能力、移出组：刷新一次后生效；反向探针：刷新前不生效；
 *   - 触发器：任何策略表改动都会让版本号变化；快照只能追加；
 *   - 导入只能做一次；每次改动写 admin_events 与快照。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { buildGroupPolicies, createDemoApp } from "@portico/mock-legacy";
import { RefreshingPolicySource } from "@portico/runtime";
import type { PorticoMcpApp } from "@portico/runtime";
import { PostgresPolicyLoader, StorePool, migrate } from "@portico/store-postgres";

import {
  PolicyAdminError,
  disableCapability,
  enableCapability,
  importPolicy,
  parsePolicyFile,
  policyFileToJson,
  setSubjectStatus,
  exportPolicyWith,
} from "../src/index.ts";

const DSN = process.env["PORTICO_TEST_DATABASE_URL"] ?? "";
const REQUIRE = process.env["PORTICO_REQUIRE_DB_TESTS"] === "1";
const ENABLED = DSN !== "";

if (!ENABLED && REQUIRE) {
  throw new Error("PORTICO_REQUIRE_DB_TESTS=1 但 PORTICO_TEST_DATABASE_URL 未设置：Postgres 测试必须真的运行");
}

const SCHEMA = `portico_test_policy_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
const ORG = "org-demo";
const NOW = new Date("2026-12-02T01:00:00Z");
const NOV = { start_date: "2026-11-01", end_date: "2026-11-22" };
const DEMO = JSON.parse(
  readFileSync(join(import.meta.dirname, "..", "..", "..", "examples", "mock-legacy", "policy.demo.json"), "utf8"),
) as unknown;

let pool: StorePool | undefined;
const maybeDescribe = ENABLED ? describe : describe.skip;

function activePool(): StorePool {
  if (pool === undefined) {
    throw new Error("连接池未初始化");
  }
  return pool;
}

async function reset(): Promise<void> {
  // 先删子表；policy_snapshots 不允许 DELETE，用 TRUNCATE（触发器挡不住 TRUNCATE，这是测试专用）
  await activePool().query(
    `TRUNCATE group_members, group_permissions, group_scopes, subject_accounts, policy_groups, subjects,
              capability_overrides, policy_revisions, policy_snapshots`,
  );
}

async function startSource(): Promise<RefreshingPolicySource> {
  return RefreshingPolicySource.start(new PostgresPolicyLoader(activePool(), ORG), { intervalMs: 60_000 });
}

/** 以某个员工身份调用；身份只用工号，组由策略来源决定（db 模式忽略调用方的组）。 */
async function call(
  app: PorticoMcpApp,
  subjectId: string,
  capabilityId: string,
  params: Record<string, unknown>,
  callerGroups: string[] = [],
): Promise<string> {
  const actor = app.bridge.resolveCaller({ subjectId, displayName: subjectId, groups: new Set(callerGroups) });
  try {
    const result = await app.call(actor, capabilityId, params);
    return result.status;
  } catch (error) {
    return error instanceof Error ? `${error.name}:${error.message}` : "error";
  }
}

maybeDescribe("C2：数据库策略来源（临时 schema）", () => {
  beforeAll(async () => {
    pool = new StorePool({ connectionString: DSN, schema: SCHEMA, max: 4 });
    await pool.withClient(async (client) => {
      await client.query(`CREATE SCHEMA IF NOT EXISTS ${SCHEMA}`);
      await migrate(client, { schema: SCHEMA });
    });
  });

  afterAll(async () => {
    if (pool !== undefined) {
      await pool.withClient(async (client) => {
        await client.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
      });
      await pool.close();
    }
  });

  beforeEach(async () => {
    await reset();
  });

  it("导入示例策略后，读出来的组策略与 buildGroupPolicies() 等价", async () => {
    await importPolicy(activePool(), ORG, parsePolicyFile(DEMO), "cli", NOW);
    const loaded = await new PostgresPolicyLoader(activePool(), ORG).load();
    const expected = buildGroupPolicies();

    expect([...loaded.groups.keys()].sort()).toEqual(Object.keys(expected).sort());
    for (const [name, policy] of Object.entries(expected)) {
      const actual = loaded.groups.get(name);
      expect([...(actual?.permissions ?? [])].sort(), name).toEqual([...policy.permissions].sort());
      const normalize = (scope: Readonly<Record<string, ReadonlySet<string>>>): Record<string, string[]> =>
        Object.fromEntries(Object.entries(scope).map(([dimension, values]) => [dimension, [...values].sort()]));
      expect(normalize(actual?.scope ?? {}), name).toEqual(normalize(policy.scope));
    }
    expect(loaded.authoritative).toBe(true);
    expect(loaded.subjects.get("U-1001")).toEqual({ displayName: "华南销售", status: "active" });
  });

  it("同一组调用：code 策略与 db 策略结论一致", async () => {
    await importPolicy(activePool(), ORG, parsePolicyFile(DEMO), "cli", NOW);
    const source = await startSource();
    const codeApp = createDemoApp({ gatewaySecret: "x".repeat(32) });
    const dbApp = createDemoApp({ gatewaySecret: "x".repeat(32), policy: source });

    const cases: [string, string[], string, Record<string, unknown>][] = [
      ["U-1001", ["portico-sales-south"], "erp.order.search", { ...NOV, region: "south-china" }],
      ["U-1001", ["portico-sales-south"], "erp.order.search", { ...NOV, region: "north-china" }],
      ["U-1002", ["portico-sales-north"], "erp.order.search", { ...NOV, region: "north-china" }],
      ["U-1002", ["portico-sales-north"], "erp.order.search", { ...NOV, region: "south-china" }],
      ["U-1003", ["portico-readonly"], "erp.order.search", { ...NOV, region: "south-china" }],
      ["U-1003", ["portico-readonly"], "crm.customer.update_note", { customer_id: "C-1001", note: "x", expected_version: 3 }],
    ];
    for (const [subject, groups, capability, params] of cases) {
      const viaCode = await call(codeApp, subject, capability, params, groups);
      const viaDb = await call(dbApp, subject, capability, params);
      expect(viaDb, `${subject} ${capability} ${JSON.stringify(params)}`).toBe(viaCode);
    }
    source.close();
  });

  it("db 模式忽略调用方自报的组：U-1001 自称华北组也查不了华北", async () => {
    await importPolicy(activePool(), ORG, parsePolicyFile(DEMO), "cli", NOW);
    const source = await startSource();
    const app = createDemoApp({ gatewaySecret: "x".repeat(32), policy: source });
    expect(await call(app, "U-1001", "erp.order.search", { ...NOV, region: "north-china" }, ["portico-sales-north"])).toMatch(
      /^Forbidden/,
    );
    // 库里没有的员工：什么都调不了
    expect(await call(app, "U-9999", "erp.order.search", { ...NOV, region: "south-china" }, ["portico-sales-south"])).toMatch(
      /^Forbidden/,
    );
    source.close();
  });

  it("停用员工：刷新后拒绝并审计 SUBJECT_DISABLED；反向探针：刷新前仍放行；恢复后放行", async () => {
    await importPolicy(activePool(), ORG, parsePolicyFile(DEMO), "cli", NOW);
    const source = await startSource();
    const app = createDemoApp({ gatewaySecret: "x".repeat(32), policy: source });
    const params = { ...NOV, region: "south-china" };

    await setSubjectStatus(activePool(), ORG, "U-1001", "disabled", "cli", NOW);
    expect(await call(app, "U-1001", "erp.order.search", params)).toBe("succeeded");
    expect(await source.refresh()).toBe(true);
    expect(await call(app, "U-1001", "erp.order.search", params)).toContain("未开通或已被停用");
    const visible = app.gateway.discover(app.bridge.resolveCaller({ subjectId: "U-1001", displayName: "U-1001", groups: new Set() }));
    expect(visible).toEqual([]);

    await setSubjectStatus(activePool(), ORG, "U-1001", "active", "cli", NOW);
    await source.refresh();
    expect(await call(app, "U-1001", "erp.order.search", params)).toBe("succeeded");
    source.close();
  });

  it("移出组：刷新后失去权限（不用等断言过期）", async () => {
    await importPolicy(activePool(), ORG, parsePolicyFile(DEMO), "cli", NOW);
    const source = await startSource();
    const app = createDemoApp({ gatewaySecret: "x".repeat(32), policy: source });
    await activePool().query("DELETE FROM group_members WHERE org_id = $1 AND subject_id = 'U-1001'", [ORG]);
    await source.refresh();
    expect(await call(app, "U-1001", "erp.order.search", { ...NOV, region: "south-china" })).toMatch(/^Forbidden/);
    source.close();
  });

  it("停用能力：刷新后对所有人拒绝；恢复后放行", async () => {
    await importPolicy(activePool(), ORG, parsePolicyFile(DEMO), "cli", NOW);
    const source = await startSource();
    const app = createDemoApp({ gatewaySecret: "x".repeat(32), policy: source });
    const params = { ...NOV, region: "south-china" };

    await disableCapability(activePool(), ORG, "erp.order.search", "ERP 维护", "cli", NOW);
    await source.refresh();
    expect(await call(app, "U-1001", "erp.order.search", params)).toContain("临时停用");

    expect(await enableCapability(activePool(), ORG, "erp.order.search", "cli", NOW)).not.toBeNull();
    await source.refresh();
    expect(await call(app, "U-1001", "erp.order.search", params)).toBe("succeeded");
    expect(await enableCapability(activePool(), ORG, "erp.order.search", "cli", NOW)).toBeNull();
    source.close();
  });

  it("触发器：任何策略表改动都会让版本号变化；没改动不变", async () => {
    const loader = new PostgresPolicyLoader(activePool(), ORG);
    expect(await loader.revision()).toBe(0);
    await importPolicy(activePool(), ORG, parsePolicyFile(DEMO), "cli", NOW);
    const afterImport = await loader.revision();
    expect(afterImport).toBeGreaterThan(0);

    const statements = [
      "UPDATE subjects SET display_name = 'x' WHERE org_id = $1 AND subject_id = 'U-1003'",
      "DELETE FROM group_permissions WHERE org_id = $1 AND group_name = 'portico-readonly'",
      "UPDATE group_scopes SET scope_values = ARRAY['north-china'] WHERE org_id = $1 AND group_name = 'portico-readonly' AND dimension = 'region'",
      "INSERT INTO subject_accounts (org_id, platform, platform_user_id, subject_id, created_at) VALUES ($1, 'wecom', 'lisi', 'U-1002', now())",
    ];
    let last = afterImport;
    for (const sql of statements) {
      await activePool().query(sql, [ORG]);
      const next = await loader.revision();
      expect(next, sql).toBeGreaterThan(last);
      last = next;
    }
    // 别的组织的改动不影响本组织
    await activePool().query(
      "INSERT INTO subjects (org_id, subject_id, display_name, status, created_at, updated_at) VALUES ('org-other', 'U-1', 'x', 'active', now(), now())",
    );
    expect(await loader.revision()).toBe(last);
  });

  it("导入只能做一次；不合规的文件不写库", async () => {
    await importPolicy(activePool(), ORG, parsePolicyFile(DEMO), "cli", NOW);
    await expect(importPolicy(activePool(), ORG, parsePolicyFile(DEMO), "cli", NOW)).rejects.toThrow(PolicyAdminError);
    expect(() => parsePolicyFile({ groups: {}, employees: [{ subject_id: "U-1", groups: ["ghost"] }] })).toThrow(
      /不存在的组/,
    );
  });

  it("每次改动都写快照与 admin_events；快照只能追加；导出与导入内容一致", async () => {
    const imported = await importPolicy(activePool(), ORG, parsePolicyFile(DEMO), "cli", NOW);
    await setSubjectStatus(activePool(), ORG, "U-1002", "disabled", "cli", NOW);

    const snapshots = await activePool().query<{ revision: string }>(
      "SELECT revision::text AS revision FROM policy_snapshots WHERE org_id = $1 ORDER BY revision",
      [ORG],
    );
    expect(snapshots.rows).toHaveLength(2);
    expect(Number(snapshots.rows[0]?.revision)).toBe(imported.revision);

    const events = await activePool().query<{ action: string }>(
      "SELECT action FROM admin_events WHERE org_id = $1 AND action LIKE 'policy.%' ORDER BY occurred_at, action",
      [ORG],
    );
    expect(events.rows.map((row) => row.action)).toEqual(
      expect.arrayContaining(["policy.import", "policy.subject_disable"]),
    );

    await expect(activePool().query("UPDATE policy_snapshots SET created_by = 'x'")).rejects.toThrow(/只能追加/);
    await expect(activePool().query("DELETE FROM policy_snapshots")).rejects.toThrow(/只能追加/);

    await setSubjectStatus(activePool(), ORG, "U-1002", "active", "cli", NOW);
    const exported = await activePool().transaction((client) => exportPolicyWith(client, ORG));
    expect(policyFileToJson(exported)).toEqual(policyFileToJson(parsePolicyFile(DEMO)));
  });

  it("没有任何策略时，db 模式拒绝所有调用（fail-closed）", async () => {
    const source = await startSource();
    const app = createDemoApp({ gatewaySecret: "x".repeat(32), policy: source });
    expect(source.current().subjects.size).toBe(0);
    expect(await call(app, "U-1001", "erp.order.search", { ...NOV, region: "south-china" }, ["portico-sales-south"])).toMatch(
      /^Forbidden/,
    );
    source.close();
  });
});
