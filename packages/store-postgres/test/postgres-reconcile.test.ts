/**
 * §17 B-2：PG 版 resolve 的原子性。
 *
 * 这一层是上一轮**唯一没有测到**的地方（上一轮只有内存实现有回滚用例，
 * 而 PG 实现根本不在一个事务里，CLI 在 `max: 1` 下还会自锁超时）。所以这里的
 * 每条用例都对着一个真实失败模式：
 *
 *   1. 审计写失败 → 记录必须仍是 uncertain（靠 BEFORE INSERT 触发器强制失败）；
 *   2. `max: 1` 的连接池下也必须能成功（原实现在这里必然超时）；
 *   3. CLI 端到端真的跑一次 `db:uncertain resolve`。
 *
 * 全部在临时 schema 里，跑完 DROP SCHEMA。
 */
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  PostgresAuditSink,
  PostgresIdempotencyStore,
  PostgresReconcileStore,
  StorePool,
  migrate,
} from "../src/index.ts";
import { reconcileResolve } from "@portico/runtime";
import type { IdempotencyScope } from "@portico/runtime";

const execFileAsync = promisify(execFile);

const DSN = process.env["PORTICO_TEST_DATABASE_URL"] ?? "";
const REQUIRE = process.env["PORTICO_REQUIRE_DB_TESTS"] === "1";
const ENABLED = DSN !== "";

if (!ENABLED && REQUIRE) {
  throw new Error(
    "PORTICO_REQUIRE_DB_TESTS=1 但 PORTICO_TEST_DATABASE_URL 未设置：Postgres 测试必须真的运行",
  );
}

const SCHEMA = `portico_test_rec_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

const SCOPE: IdempotencyScope = {
  orgId: "org-demo",
  actorId: "U-1001",
  capabilityId: "crm.customer.update_note",
  idempotencyKey: "rec-key-1",
};

const maybeDescribe = ENABLED ? describe : describe.skip;

maybeDescribe("PG 版 reconcile（临时 schema）", () => {
  let pool: StorePool | undefined;

  async function seedUncertain(key: string): Promise<void> {
    if (pool === undefined) {
      throw new Error("连接池未初始化");
    }
    const store = new PostgresIdempotencyStore(pool);
    const scope = { ...SCOPE, idempotencyKey: key };
    await store.claim({
      scope,
      requestDigest: `digest-${key}`,
      traceId: `trc_${key}`,
      leaseMs: 60_000,
      ttlMs: 86_400_000,
    });
    await store.markUncertain(scope, `trc_${key}`);
  }

  async function stateOf(key: string): Promise<string | undefined> {
    if (pool === undefined) {
      throw new Error("连接池未初始化");
    }
    const result = await pool.query<{ state: string }>(
      "SELECT state FROM idempotency_records WHERE idempotency_key = $1",
      [key],
    );
    return result.rows[0]?.state;
  }

  async function auditCount(): Promise<number> {
    if (pool === undefined) {
      throw new Error("连接池未初始化");
    }
    const result = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM audit_events WHERE operation = 'reconcile'",
    );
    return result.rows[0]?.n ?? 0;
  }

  beforeAll(async () => {
    pool = new StorePool({ connectionString: DSN, schema: SCHEMA, max: 4 });
    await pool.withClient(async (client) => {
      await client.query(`CREATE SCHEMA IF NOT EXISTS ${SCHEMA}`);
      await migrate(client, { schema: SCHEMA });
    });
  }, 60_000);

  afterAll(async () => {
    if (pool === undefined) {
      return;
    }
    await pool.withClient(async (client) => {
      // 触发器与函数都随 schema 一起删
      await client.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    });
    await pool.close();
    // eslint-disable-next-line no-console -- 汇报里要确认临时 schema 已清理
    console.log(`[db] 已删除临时 schema ${SCHEMA}`);
  }, 60_000);

  it("正常路径：executed 改成 resolved_executed，并写一条 reconcile 审计", async () => {
    if (pool === undefined) {
      throw new Error("连接池未初始化");
    }
    await seedUncertain("ok-executed");

    const result = await reconcileResolve({
      store: new PostgresReconcileStore(pool),
      scope: { ...SCOPE, idempotencyKey: "ok-executed" },
      as: "executed",
      by: "alice",
      note: "上游确认已写入",
      osUser: "deploy-bot",
    });

    expect(result.applied).toBe(true);
    expect(await stateOf("ok-executed")).toBe("resolved_executed");

    const events = await new PostgresAuditSink(pool).list({
      orgId: "org-demo",
      limit: 10,
    });
    const reconcileEvent = events.find((event) => event.operation === "reconcile");
    expect(reconcileEvent?.reasonCode).toBe("MANUAL_RESOLVE_EXECUTED");
    expect(reconcileEvent?.reasonDetail).toBe(
      "by=alice; os_user=deploy-bot; note=上游确认已写入",
    );
  }, 60_000);

  it("B-1 数据层兜底：resolved_executed 的 locked_until 与 expires_at 一致且都在未来", async () => {
    if (pool === undefined) {
      throw new Error("连接池未初始化");
    }
    await seedUncertain("ok-lock");

    await reconcileResolve({
      store: new PostgresReconcileStore(pool),
      scope: { ...SCOPE, idempotencyKey: "ok-lock" },
      as: "executed",
      by: "alice",
      note: "x",
      osUser: "deploy-bot",
    });

    const row = await pool.query<{ locked_until: Date; expires_at: Date; now: Date }>(
      `SELECT locked_until, expires_at, now() AS now
         FROM idempotency_records WHERE idempotency_key = 'ok-lock'`,
    );
    const record = row.rows[0];
    expect(record?.locked_until.getTime()).toBe(record?.expires_at.getTime());
    // 两个时间都由数据库 now() 算出（M-7③）
    expect(record?.locked_until.getTime()).toBeGreaterThan((record?.now.getTime() ?? 0) + 3_600_000);
  }, 60_000);

  it("正常路径：not-executed 删除记录", async () => {
    if (pool === undefined) {
      throw new Error("连接池未初始化");
    }
    await seedUncertain("ok-not-executed");

    const result = await reconcileResolve({
      store: new PostgresReconcileStore(pool),
      scope: { ...SCOPE, idempotencyKey: "ok-not-executed" },
      as: "not-executed",
      by: "alice",
      note: "上游确认没有执行",
      osUser: "deploy-bot",
    });

    expect(result.applied).toBe(true);
    expect(await stateOf("ok-not-executed")).toBeUndefined();
  }, 60_000);

  it("B-2 审计写失败 → 整个事务回滚，记录仍是 uncertain", async () => {
    if (pool === undefined) {
      throw new Error("连接池未初始化");
    }
    await seedUncertain("fail-executed");

    // 用一个总是抛错的 BEFORE INSERT 触发器强制审计写入失败
    await pool.withClient(async (client) => {
      await client.query(`
        CREATE OR REPLACE FUNCTION ${SCHEMA}.reject_audit() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          RAISE EXCEPTION '审计写入被测试触发器拒绝';
        END $$;
      `);
      await client.query(
        `CREATE TRIGGER audit_events_reject BEFORE INSERT ON ${SCHEMA}.audit_events
           FOR EACH ROW EXECUTE FUNCTION ${SCHEMA}.reject_audit()`,
      );
    });

    try {
      const before = await auditCount();
      const error = await reconcileResolve({
        store: new PostgresReconcileStore(pool),
        scope: { ...SCOPE, idempotencyKey: "fail-executed" },
        as: "executed",
        by: "alice",
        note: "x",
        osUser: "deploy-bot",
      }).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain("审计写入被测试触发器拒绝");
      // **核心断言**：记录必须回到 uncertain，而不是 resolved_executed
      expect(await stateOf("fail-executed")).toBe("uncertain");
      expect(await auditCount()).toBe(before);
    } finally {
      await pool.withClient(async (client) => {
        await client.query(`DROP TRIGGER IF EXISTS audit_events_reject ON ${SCHEMA}.audit_events`);
        await client.query(`DROP FUNCTION IF EXISTS ${SCHEMA}.reject_audit()`);
      });
    }
  }, 60_000);

  it("B-2 审计写失败 → not-executed 也不删记录", async () => {
    if (pool === undefined) {
      throw new Error("连接池未初始化");
    }
    await seedUncertain("fail-not-executed");

    await pool.withClient(async (client) => {
      await client.query(`
        CREATE OR REPLACE FUNCTION ${SCHEMA}.reject_audit2() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          RAISE EXCEPTION '审计写入被测试触发器拒绝';
        END $$;
      `);
      await client.query(
        `CREATE TRIGGER audit_events_reject2 BEFORE INSERT ON ${SCHEMA}.audit_events
           FOR EACH ROW EXECUTE FUNCTION ${SCHEMA}.reject_audit2()`,
      );
    });

    try {
      await expect(
        reconcileResolve({
          store: new PostgresReconcileStore(pool),
          scope: { ...SCOPE, idempotencyKey: "fail-not-executed" },
          as: "not-executed",
          by: "alice",
          note: "x",
          osUser: "deploy-bot",
        }),
      ).rejects.toThrow(/审计写入被测试触发器拒绝/);

      expect(await stateOf("fail-not-executed")).toBe("uncertain");
    } finally {
      await pool.withClient(async (client) => {
        await client.query(`DROP TRIGGER IF EXISTS audit_events_reject2 ON ${SCHEMA}.audit_events`);
        await client.query(`DROP FUNCTION IF EXISTS ${SCHEMA}.reject_audit2()`);
      });
    }
  }, 60_000);

  it("B-2 max:1 的连接池下也能成功（原实现必然自锁超时）", async () => {
    // 单独一个 max:1 的池，模拟 CLI 的配置
    const single = new StorePool({ connectionString: DSN, schema: SCHEMA, max: 1 });
    try {
      const store = new PostgresIdempotencyStore(single);
      const scope = { ...SCOPE, idempotencyKey: "single-conn" };
      await store.claim({
        scope,
        requestDigest: "digest-single",
        traceId: "trc_single",
        leaseMs: 60_000,
        ttlMs: 86_400_000,
      });
      await store.markUncertain(scope, "trc_single");

      const result = await reconcileResolve({
        store: new PostgresReconcileStore(single),
        scope,
        as: "executed",
        by: "alice",
        note: "单连接",
        osUser: "deploy-bot",
      });

      expect(result.applied).toBe(true);
      const check = await single.query<{ state: string }>(
        "SELECT state FROM idempotency_records WHERE idempotency_key = 'single-conn'",
      );
      expect(check.rows[0]?.state).toBe("resolved_executed");
    } finally {
      await single.close();
    }
  }, 60_000);

  it("CLI 端到端：pnpm db:uncertain resolve 真的能成功", async () => {
    if (pool === undefined) {
      throw new Error("连接池未初始化");
    }
    await seedUncertain("cli-resolve");

    const repoRoot = join(import.meta.dirname, "..", "..", "..");
    const script = join(repoRoot, "packages", "store-postgres", "src", "cli-uncertain.ts");
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        script,
        "resolve",
        "org-demo",
        "U-1001",
        "crm.customer.update_note",
        "cli-resolve",
        "--as",
        "executed",
        "--by",
        "cli-alice",
        "--note",
        "CLI 端到端",
      ],
      {
        env: {
          ...process.env,
          PORTICO_DATABASE_URL: DSN,
          PORTICO_DB_SCHEMA: SCHEMA,
        },
        timeout: 30_000,
      },
    );

    expect(stdout).toContain("已核对：executed");
    expect(await stateOf("cli-resolve")).toBe("resolved_executed");

    // M-7①：审计里记的是真正执行 CLI 的操作系统用户
    const events = await new PostgresAuditSink(pool).list({ limit: 50 });
    const event = events.find(
      (candidate) =>
        candidate.operation === "reconcile" &&
        (candidate.reasonDetail ?? "").includes("note=CLI 端到端"),
    );
    expect(event?.reasonDetail).toMatch(/by=cli-alice; os_user=[^;]+; note=CLI 端到端/);
  }, 60_000);
});

if (!ENABLED) {
  console.log("[skip] PG reconcile 测试：未设置 PORTICO_TEST_DATABASE_URL");
}
