/**
 * §16.6：`roles.sql` 的实测。
 *
 * 只在 CI 的一次性 Postgres 容器里跑（`PORTICO_ROLE_TESTS=1`）。本地共享库
 * **默认跳过**——跑一次会在你的库里留下三个角色，而且 roles.sql 需要超级用户，
 * 本地库的账号虽然是超级用户，也不必为了测试去建角色。
 *
 * 断言的都是"权限边界"，不是"功能可用"：app 能写审计但不能改、不能 DDL、
 * 不能清理；maint 能清理但不能 DDL；app 不是任何表的属主（与 §16.5 对应）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import pg from "pg";

import { StorePool, migrate } from "../src/index.ts";

const DSN = process.env["PORTICO_TEST_DATABASE_URL"] ?? "";
const ENABLED = process.env["PORTICO_ROLE_TESTS"] === "1" && DSN !== "";

const SCHEMA = `portico_roles_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
const APP = "portico_app_test";
const MAINT = "portico_maint_test";
// owner 必须与 app 分开：脚本里两个角色承担不同职责，映射到同一个会撞名
const OWNER = "portico_owner_test";
const APP_PASSWORD = "app-test-password-123456";
const MAINT_PASSWORD = "maint-test-password-123456";

/** 用给定角色连库，返回一个查询函数。 */
function clientFor(role: string, password: string): pg.Client {
  const parsed = new URL(DSN);
  parsed.username = role;
  parsed.password = password;
  return new pg.Client({ connectionString: parsed.toString() });
}

const maybeDescribe = ENABLED ? describe : describe.skip;

maybeDescribe("roles.sql（临时角色 + 临时 schema）", () => {
  let admin: pg.Client;

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: DSN });
    await admin.connect();

    // 1. 建 schema 并跑迁移（用当前账号，扮演 portico_owner 的角色）
    await admin.query(`CREATE SCHEMA IF NOT EXISTS ${SCHEMA}`);
    const pool = new StorePool({ connectionString: DSN, schema: SCHEMA, max: 1 });
    await pool.withClient((client) => migrate(client, { schema: SCHEMA }));
    await pool.close();

    // 2. 角色由 roles.sql 自己创建（脚本里的 CREATE ROLE）；
    //    密码通过替换 :'app_password' / :'maint_password' 注入。

    // 先清掉上次失败运行留下的同名角色，让本用例可重复执行
    for (const role of [APP, MAINT, OWNER]) {
      await admin.query(`DROP ROLE IF EXISTS ${role}`);
    }

    // 3. 跑 roles.sql 的等价授权（脚本本身用 psql 变量，这里直接执行同一批 GRANT）
    const rolesSql = readFileSync(join(import.meta.dirname, "..", "sql", "roles.sql"), "utf8");
    // 把 psql 变量换成实际值，去掉 psql 专属的行（\set / \if / \echo / \quit / \prompt）
    const executable = rolesSql
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("\\"))
      .join("\n")
      // 先把 psql 的变量占位换成真实值：
      //   :'app_password' / :'maint_password' 带引号，替换成带引号的字面量；
      //   :"schema" 带双引号，替换成标识符。
      .replace(/:'app_password'/g, `'${APP_PASSWORD}'`)
      .replace(/:'maint_password'/g, `'${MAINT_PASSWORD}'`)
      .replace(/:\s*"schema"/g, SCHEMA)
      .replaceAll("portico_app", APP)
      .replaceAll("portico_maint", MAINT)
      .replaceAll("portico_owner", OWNER);
    for (const statement of executable.split(";")) {
      // 逐行剔除注释：不能只看"整块是不是以 -- 开头"——那会把
      // "注释 + 紧跟其后的 GRANT"整块跳过，权限就不会被授予。
      const cleaned = statement
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("--"))
        .join("\n")
        .trim();
      if (cleaned !== "") {
        await admin.query(cleaned);
      }
    }
  }, 60_000);

  afterAll(async () => {
    // 先撤权限再删角色，否则 DROP ROLE 会因为有依赖而失败
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    for (const role of [APP, MAINT, OWNER]) {
      await admin.query(`DROP ROLE IF EXISTS ${role}`);
    }
    await admin.end();
  }, 60_000);

  it("app 能写审计（INSERT）", async () => {
    const client = clientFor(APP, APP_PASSWORD);
    await client.connect();
    try {
      await client.query(`SET search_path TO ${SCHEMA}, pg_catalog`);
      await client.query(
        `INSERT INTO audit_events (event_id, occurred_at, org_id, actor_id, capability_id,
           operation, phase, decision, reason, reason_code, trace_id, result_status, latency_ms)
         VALUES ('evt_app_insert', now(), 'o', 'a', 'c', 'invoke', 'outcome', 'allow', 'OK', 'OK', 'trc_app', 'succeeded', 0)`,
      );
      const read = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM audit_events");
      expect(read.rows[0]?.n ?? 0).toBeGreaterThanOrEqual(1);
    } finally {
      await client.end();
    }
  }, 30_000);

  it("app 不能 UPDATE 审计（既没有权限，触发器也挡）", async () => {
    const client = clientFor(APP, APP_PASSWORD);
    await client.connect();
    try {
      await client.query(`SET search_path TO ${SCHEMA}, pg_catalog`);
      await expect(
        client.query("UPDATE audit_events SET reason = 'tampered' WHERE event_id = 'evt_app_insert'"),
      ).rejects.toThrow(/permission denied|只能追加/i);
    } finally {
      await client.end();
    }
  }, 30_000);

  it("app 不能 DELETE 审计", async () => {
    const client = clientFor(APP, APP_PASSWORD);
    await client.connect();
    try {
      await client.query(`SET search_path TO ${SCHEMA}, pg_catalog`);
      await expect(client.query("DELETE FROM audit_events")).rejects.toThrow(/permission denied/i);
    } finally {
      await client.end();
    }
  }, 30_000);

  it("app 不能执行 DDL", async () => {
    const client = clientFor(APP, APP_PASSWORD);
    await client.connect();
    try {
      await client.query(`SET search_path TO ${SCHEMA}, pg_catalog`);
      await expect(client.query("CREATE TABLE app_should_not (id int)")).rejects.toThrow(
        /permission denied/i,
      );
      // DROP 报的是"must be owner of table …"——同样是拒绝，只是措辞不同
      await expect(client.query("DROP TABLE audit_events")).rejects.toThrow(
        /permission denied|must be owner/i,
      );
    } finally {
      await client.end();
    }
  }, 30_000);

  it("app 不能调用 purge_expired", async () => {
    const client = clientFor(APP, APP_PASSWORD);
    await client.connect();
    try {
      await client.query(`SET search_path TO ${SCHEMA}, pg_catalog`);
      await expect(client.query("SELECT * FROM purge_expired(180)")).rejects.toThrow(
        /permission denied/i,
      );
    } finally {
      await client.end();
    }
  }, 30_000);

  it("maint 能调用 purge_expired", async () => {
    const client = clientFor(MAINT, MAINT_PASSWORD);
    await client.connect();
    try {
      await client.query(`SET search_path TO ${SCHEMA}, pg_catalog`);
      const result = await client.query<{ audit_deleted: string }>("SELECT * FROM purge_expired(180)");
      expect(result.rows).toHaveLength(1);
    } finally {
      await client.end();
    }
  }, 30_000);

  it("maint 不能执行 DDL，也不能直接改审计", async () => {
    const client = clientFor(MAINT, MAINT_PASSWORD);
    await client.connect();
    try {
      await client.query(`SET search_path TO ${SCHEMA}, pg_catalog`);
      await expect(client.query("CREATE TABLE maint_should_not (id int)")).rejects.toThrow(
        /permission denied/i,
      );
      await expect(client.query("DELETE FROM audit_events")).rejects.toThrow(/permission denied/i);
    } finally {
      await client.end();
    }
  }, 30_000);

  it("app 不是任何表的属主（与 §16.5 对应）", async () => {
    const result = await admin.query<{ owned: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM pg_tables t JOIN pg_roles r ON r.rolname = $1
          WHERE t.schemaname = $2 AND t.tableowner = r.rolname
       ) AS owned`,
      [APP, SCHEMA],
    );
    expect(result.rows[0]?.owned).toBe(false);
  });

  it("PUBLIC 仍然不能执行 purge_expired", async () => {
    const acl = await admin.query<{ proacl: string[] | null }>(
      `SELECT p.proacl::text[] AS proacl
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = $1 AND p.proname = 'purge_expired'`,
      [SCHEMA],
    );
    expect((acl.rows[0]?.proacl ?? []).join(",")).not.toMatch(/(^|,)=X\//);
  });
});

// 让"没开开关"这件事在输出里可见，而不是静默什么都不跑
if (!ENABLED) {
  // eslint-disable-next-line no-console -- 明确告诉人为什么没跑
  console.log(
    `[skip] roles.sql 测试：PORTICO_ROLE_TESTS=${
      process.env["PORTICO_ROLE_TESTS"] ?? "(未设置)"
    }，连接串${DSN === "" ? "未设置" : "已设置"}`,
  );
}
