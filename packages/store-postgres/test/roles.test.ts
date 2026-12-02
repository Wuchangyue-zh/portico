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

import { PostgresReconcileStore, StorePool, isObjectOwner, migrate } from "../src/index.ts";
import { reconcileResolve } from "@portico/runtime";

const DSN = process.env["PORTICO_TEST_DATABASE_URL"] ?? "";
const ENABLED = process.env["PORTICO_ROLE_TESTS"] === "1" && DSN !== "";

const SCHEMA = `portico_roles_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
const APP = "portico_app_test";
const MAINT = "portico_maint_test";
// owner 必须与 app 分开：脚本里两个角色承担不同职责，映射到同一个会撞名
const OWNER = "portico_owner_test";
const CONSOLE = "portico_console_test";
const APP_PASSWORD = "app-test-password-123456";
const MAINT_PASSWORD = "maint-test-password-123456";
const CONSOLE_PASSWORD = "console-test-password-123456";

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
    for (const role of [APP, MAINT, OWNER, CONSOLE]) {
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
      .replace(/:'console_password'/g, `'${CONSOLE_PASSWORD}'`)
      .replace(/:\s*"schema"/g, SCHEMA)
      .replaceAll("portico_app", APP)
      .replaceAll("portico_maint", MAINT)
      .replaceAll("portico_owner", OWNER)
      .replaceAll("portico_console", CONSOLE);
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
    for (const role of [APP, MAINT, OWNER, CONSOLE]) {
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

  // ---- §17 M-6 ----

  it("M-6：maint 能完成一次 resolve（executed 与 not-executed 两种结论）", async () => {
    const executedScope = {
      orgId: "org-demo",
      actorId: "U-9001",
      capabilityId: "crm.customer.update_note",
      idempotencyKey: "m6-executed",
    };
    const deletedScope = { ...executedScope, idempotencyKey: "m6-deleted" };

    for (const scope of [executedScope, deletedScope]) {
      await admin.query(
        `INSERT INTO ${SCHEMA}.idempotency_records
           (org_id, actor_id, capability_id, idempotency_key, request_digest, state,
            trace_id, locked_until, expires_at)
         VALUES ($1, $2, $3, $4, 'digest-m6', 'uncertain', 'trc_m6', now(), now() + interval '1 day')`,
        [scope.orgId, scope.actorId, scope.capabilityId, scope.idempotencyKey],
      );
    }

    const parsed = new URL(DSN);
    parsed.username = MAINT;
    parsed.password = MAINT_PASSWORD;
    const pool = new StorePool({ connectionString: parsed.toString(), schema: SCHEMA, max: 1 });
    try {
      const store = new PostgresReconcileStore(pool);

      const executed = await reconcileResolve({
        store,
        scope: executedScope,
        as: "executed",
        by: "ci-runner",
        note: "CI：上游确认已写入",
        osUser: "ci",
      });
      expect(executed.applied).toBe(true);

      const deleted = await reconcileResolve({
        store,
        scope: deletedScope,
        as: "not-executed",
        by: "ci-runner",
        note: "CI：上游确认未执行",
        osUser: "ci",
      });
      expect(deleted.applied).toBe(true);
    } finally {
      await pool.close();
    }

    const kept = await admin.query<{ state: string; bounded: boolean }>(
      `SELECT state, locked_until >= expires_at AS bounded
         FROM ${SCHEMA}.idempotency_records WHERE idempotency_key = $1`,
      [executedScope.idempotencyKey],
    );
    expect(kept.rows[0]?.state).toBe("resolved_executed");
    // B-1 数据层兜底：locked_until 也被推到 expires_at，旧代码只会得到有界的 Conflict
    expect(kept.rows[0]?.bounded).toBe(true);

    const gone = await admin.query(
      `SELECT 1 FROM ${SCHEMA}.idempotency_records WHERE idempotency_key = $1`,
      [deletedScope.idempotencyKey],
    );
    expect(gone.rowCount).toBe(0);

    const audits = await admin.query<{ reason_code: string; actor_id: string }>(
      `SELECT reason_code, actor_id FROM ${SCHEMA}.audit_events
        WHERE operation = 'reconcile' ORDER BY occurred_at`,
    );
    expect(audits.rows.map((row) => row.reason_code).sort()).toEqual([
      "MANUAL_RESOLVE_EXECUTED",
      "MANUAL_RESOLVE_NOT_EXECUTED",
    ]);
    expect(audits.rows.every((row) => row.actor_id === "ci-runner")).toBe(true);
  }, 60_000);

  // ---- 第 10 轮复核 R10-04：0005 / 0006 的授权 ----

  /** 以某个角色连库，设好 search_path，跑完关闭。 */
  async function asRole<T>(role: string, secret: string, run: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = clientFor(role, secret);
    await client.connect();
    try {
      await client.query(`SET search_path TO ${SCHEMA}, pg_catalog`);
      return await run(client);
    } finally {
      await client.end();
    }
  }

  const ADMIN_EVENT = `INSERT INTO admin_events (event_id, occurred_at, org_id, admin_subject_id, action, trace_id)
     VALUES ($1, now(), 'org-r10', 'cli', 'console.role_grant', 'trc_r10')`;

  it("R10-04：app 能读迁移版本与策略表，不能写策略表、不能写迁移记录", async () => {
    await asRole(APP, APP_PASSWORD, async (client) => {
      const version = await client.query<{ v: number }>("SELECT max(version)::int AS v FROM schema_migrations");
      expect(version.rows[0]?.v ?? 0).toBeGreaterThanOrEqual(6);
      await client.query("SELECT count(*) FROM subjects");
      await client.query("SELECT count(*) FROM policy_revisions");
      await client.query("SELECT count(*) FROM capability_overrides");
      await expect(
        client.query(
          "INSERT INTO subjects (org_id, subject_id, display_name, status, created_at, updated_at) VALUES ('org-r10', 'U-app', 'x', 'active', now(), now())",
        ),
      ).rejects.toThrow(/permission denied/i);
      await expect(
        client.query("INSERT INTO schema_migrations (version, name, checksum) VALUES (999, 'x', 'x')"),
      ).rejects.toThrow(/permission denied/i);
      await expect(client.query("SELECT count(*) FROM console_sessions")).rejects.toThrow(/permission denied/i);
      // 0007：app 能写心跳
      await client.query(
        `INSERT INTO policy_consumers (org_id, consumer, instance, revision, seen_at) VALUES ('org-r10', 'runtime', 'host:1', 1, now())
         ON CONFLICT (org_id, consumer, instance) DO UPDATE SET revision = EXCLUDED.revision, seen_at = EXCLUDED.seen_at`,
      );
    });
  }, 30_000);

  it("R10-04：console 能写策略表（触发器把版本号加 1）、能读审计；不能写审计、不能授予 Console 角色、不能改操作记录", async () => {
    await asRole(CONSOLE, CONSOLE_PASSWORD, async (client) => {
      await client.query("SELECT max(version) FROM schema_migrations");
      await client.query(
        "INSERT INTO subjects (org_id, subject_id, display_name, status, created_at, updated_at) VALUES ('org-r10', 'U-r10', 'x', 'active', now(), now())",
      );
      const revision = await client.query<{ revision: string }>(
        "SELECT revision::text AS revision FROM policy_revisions WHERE org_id = 'org-r10'",
      );
      expect(Number(revision.rows[0]?.revision ?? "0")).toBeGreaterThanOrEqual(1);
      await client.query(
        "INSERT INTO policy_snapshots (org_id, revision, snapshot, created_by, created_at) VALUES ('org-r10', 1, '{}'::jsonb, 'U-r10', now())",
      );
      await expect(client.query("UPDATE policy_snapshots SET created_by = 'x'")).rejects.toThrow(
        /permission denied|只能追加/i,
      );
      await client.query("SELECT count(*) FROM audit_events");
      // 0007：console 只读心跳
      await client.query("SELECT count(*) FROM policy_consumers");
      await expect(
        client.query("DELETE FROM policy_consumers"),
      ).rejects.toThrow(/permission denied/i);
      await expect(
        client.query(
          `INSERT INTO audit_events (event_id, occurred_at, org_id, actor_id, capability_id,
             operation, phase, decision, reason, reason_code, trace_id, result_status, latency_ms)
           VALUES ('evt_console', now(), 'o', 'a', 'c', 'invoke', 'outcome', 'allow', 'OK', 'OK', 'trc_c', 'succeeded', 0)`,
        ),
      ).rejects.toThrow(/permission denied/i);
      await expect(
        client.query(
          "INSERT INTO console_roles (org_id, subject_id, role, granted_at, granted_by) VALUES ('org-r10', 'U-r10', 'admin', now(), 'self')",
        ),
      ).rejects.toThrow(/permission denied/i);
      await client.query(ADMIN_EVENT, ["adm_r10_console"]);
      await expect(client.query("UPDATE admin_events SET target = 'x'")).rejects.toThrow(/permission denied|只能追加/i);
      await expect(client.query("DELETE FROM admin_events")).rejects.toThrow(/permission denied|只能追加/i);
      await expect(client.query("CREATE TABLE console_should_not (id int)")).rejects.toThrow(/permission denied/i);
      // 会话与登录令牌可读写（登录、退出、生成登录链接）
      await client.query("SELECT count(*) FROM console_sessions");
      await client.query("DELETE FROM console_login_tokens WHERE expires_at < now()");
    });
  }, 30_000);

  it("R10-04：maint 能授予与撤销 Console 角色（并删掉会话、写操作记录）", async () => {
    await asRole(MAINT, MAINT_PASSWORD, async (client) => {
      await client.query(
        "INSERT INTO console_roles (org_id, subject_id, role, granted_at, granted_by) VALUES ('org-r10', 'U-r10m', 'auditor', now(), 'cli')",
      );
      const roles = await client.query("SELECT role FROM console_roles WHERE org_id = 'org-r10' AND subject_id = 'U-r10m'");
      expect(roles.rowCount).toBe(1);
      await client.query("DELETE FROM console_sessions WHERE org_id = 'org-r10' AND subject_id = 'U-r10m'");
      await client.query("DELETE FROM console_roles WHERE org_id = 'org-r10' AND subject_id = 'U-r10m'");
      await client.query(ADMIN_EVENT, ["adm_r10_maint"]);
      await expect(
        client.query(
          "INSERT INTO subjects (org_id, subject_id, display_name, status, created_at, updated_at) VALUES ('org-r10', 'U-m', 'x', 'active', now(), now())",
        ),
      ).rejects.toThrow(/permission denied/i);
    });
  }, 30_000);

  it("R10-04：console 账号连接时不是任何对象的属主（preflight 不会拒绝）", async () => {
    const parsed = new URL(DSN);
    parsed.username = CONSOLE;
    parsed.password = CONSOLE_PASSWORD;
    const pool = new StorePool({ connectionString: parsed.toString(), schema: SCHEMA, max: 1 });
    try {
      await expect(isObjectOwner(pool)).resolves.toBe(false);
    } finally {
      await pool.close();
    }
  }, 30_000);

  // ---- §17 M-5 ----

  it("M-5：app 对 schema、表、purge_expired、audit_events_immutable 的属主都不是 MEMBER", async () => {
    const result = await admin.query<{
      table_owner_member: boolean;
      schema_owner_member: boolean;
      function_owner_member: boolean;
    }>(
      `SELECT
         EXISTS (
           SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = $2 AND c.relkind IN ('r', 'p')
              AND pg_has_role($1, c.relowner, 'MEMBER')
         ) AS table_owner_member,
         COALESCE(
           pg_has_role($1, (SELECT nspowner FROM pg_namespace WHERE nspname = $2), 'MEMBER'),
           false
         ) AS schema_owner_member,
         EXISTS (
           SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = $2
              AND pg_has_role($1, p.proowner, 'MEMBER')
         ) AS function_owner_member`,
      [APP, SCHEMA],
    );

    // console 角色同样不能是任何对象的属主
    const forConsole = await admin.query<{ owned: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $2 AND pg_has_role($1, c.relowner, 'MEMBER')
       ) OR EXISTS (
         SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = $2 AND pg_has_role($1, p.proowner, 'MEMBER')
       ) AS owned`,
      [CONSOLE, SCHEMA],
    );
    expect(forConsole.rows[0]?.owned).toBe(false);

    expect(result.rows[0]).toEqual({
      table_owner_member: false,
      schema_owner_member: false,
      function_owner_member: false,
    });
  });

  it("M-5：成员关系也算属主（三个分支各自成立）", async () => {
    const scratch = `${SCHEMA}_m5`;
    const owner = await admin.query<{ user: string }>("SELECT current_user AS user");
    const adminUser = owner.rows[0]?.user ?? "";

    await admin.query(`CREATE SCHEMA ${scratch}`);
    await admin.query(`GRANT ${OWNER} TO ${APP}`);

    const parsed = new URL(DSN);
    parsed.username = APP;
    parsed.password = APP_PASSWORD;
    const pool = new StorePool({ connectionString: parsed.toString(), schema: scratch, max: 1 });

    try {
      await expect(isObjectOwner(pool)).resolves.toBe(false);

      // 分支 1：schema 本身的属主
      await admin.query(`ALTER SCHEMA ${scratch} OWNER TO ${OWNER}`);
      await expect(isObjectOwner(pool)).resolves.toBe(true);
      await admin.query(`ALTER SCHEMA ${scratch} OWNER TO ${adminUser}`);
      await expect(isObjectOwner(pool)).resolves.toBe(false);

      // 分支 2：audit_events_immutable 的属主
      await admin.query(
        `CREATE FUNCTION ${scratch}.audit_events_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN RAISE EXCEPTION 'nope'; END $$`,
      );
      await admin.query(`ALTER FUNCTION ${scratch}.audit_events_immutable() OWNER TO ${OWNER}`);
      await expect(isObjectOwner(pool)).resolves.toBe(true);
      await admin.query(`DROP FUNCTION ${scratch}.audit_events_immutable()`);
      await expect(isObjectOwner(pool)).resolves.toBe(false);

      // 分支 2b（R10-04）：任意函数的属主也算——以前只查两个固定函数名，这里换一个名字
      await admin.query(
        `CREATE FUNCTION ${scratch}.bump_policy_revision() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN RETURN NULL; END $$`,
      );
      await admin.query(`ALTER FUNCTION ${scratch}.bump_policy_revision() OWNER TO ${OWNER}`);
      await expect(isObjectOwner(pool)).resolves.toBe(true);
      await admin.query(`DROP FUNCTION ${scratch}.bump_policy_revision()`);
      await expect(isObjectOwner(pool)).resolves.toBe(false);

      // 分支 3：表的属主
      await admin.query(`CREATE TABLE ${scratch}.t (id int)`);
      await admin.query(`ALTER TABLE ${scratch}.t OWNER TO ${OWNER}`);
      await expect(isObjectOwner(pool)).resolves.toBe(true);
    } finally {
      await pool.close();
      await admin.query(`REVOKE ${OWNER} FROM ${APP}`);
      await admin.query(`DROP SCHEMA IF EXISTS ${scratch} CASCADE`);
    }
  }, 60_000);
});

// 让"没开开关"这件事在输出里可见，而不是静默什么都不跑
if (!ENABLED) {
   
  console.log(
    `[skip] roles.sql 测试：PORTICO_ROLE_TESTS=${
      process.env["PORTICO_ROLE_TESTS"] ?? "(未设置)"
    }，连接串${DSN === "" ? "未设置" : "已设置"}`,
  );
}
