/**
 * Postgres 实现跑同一套接口测试。
 *
 * 隔离方式（设计 §8）：每次运行新建临时 schema `portico_test_<随机>`，
 * 在里面跑迁移，跑完 `DROP SCHEMA … CASCADE`。**绝不碰正式 schema**。
 *
 * 连接串来自 `PORTICO_TEST_DATABASE_URL`。没设置时：
 *   - `PORTICO_REQUIRE_DB_TESTS=1` → 整个文件失败（CI 用这个，防止静默跳过）；
 *   - 否则跳过（本地没数据库时仍然能跑其余测试）。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PostgresAuditSink, PostgresIdempotencyStore, StorePool, migrate } from "../src/index.ts";

import { AUDIT_BASE, SCOPE, runAuditSinkSuite, runIdempotencySuite } from "./store-contract.ts";
import type { StoreFixture } from "./store-contract.ts";

const DSN = process.env["PORTICO_TEST_DATABASE_URL"] ?? "";
const REQUIRE = process.env["PORTICO_REQUIRE_DB_TESTS"] === "1";
const ENABLED = DSN !== "";

if (!ENABLED && REQUIRE) {
  // 不能静默跳过：CI 设了 PORTICO_REQUIRE_DB_TESTS=1，缺少连接串就是配置错误
  throw new Error(
    "PORTICO_REQUIRE_DB_TESTS=1 但 PORTICO_TEST_DATABASE_URL 未设置：Postgres 测试必须真的运行",
  );
}

const SCHEMA = `portico_test_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

let pool: StorePool | undefined;

// eslint-disable-next-line @typescript-eslint/require-await -- 与内存实现同签名，便于共用测试套件
async function makeFixture(): Promise<StoreFixture> {
  if (pool === undefined) {
    throw new Error("连接池尚未初始化");
  }
  const active = pool;
  return {
    audit: new PostgresAuditSink(active),
    idempotency: new PostgresIdempotencyStore(active),
    reset: async (): Promise<void> => {
      // TRUNCATE 而不是 DROP：表结构留着，只在用例之间清数据。
      // audit_events 上的触发器挡的是 UPDATE，TRUNCATE 不受影响。
      await active.query("TRUNCATE audit_events, idempotency_records");
    },
  };
}

// 没有连接串时用 describe.skip，用例会显示为 skipped 而不是消失
const maybeDescribe = ENABLED ? describe : describe.skip;

maybeDescribe("Postgres 实现（临时 schema）", () => {
  beforeAll(async () => {
    pool = new StorePool({ connectionString: DSN, schema: SCHEMA, max: 4 });
    await pool.withClient(async (client) => {
      await client.query(`CREATE SCHEMA IF NOT EXISTS ${SCHEMA}`);
      await migrate(client, { schema: SCHEMA });
    });
  });

  afterAll(async () => {
    if (pool === undefined) {
      return;
    }
    // 即使断言失败也要删，否则测试库里会堆满 portico_test_* 的残留
    await pool.withClient(async (client) => {
      await client.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    });
    await pool.close();
    console.log(`[db] 已删除临时 schema ${SCHEMA}`);
  });

  runAuditSinkSuite("Postgres", makeFixture);
  runIdempotencySuite("Postgres", makeFixture);

  describe("Postgres 特有的约束", () => {
    it("对 audit_events 执行 UPDATE 会报错（只能追加）", async () => {
      if (pool === undefined) {
        throw new Error("连接池未初始化");
      }
      const event = await new PostgresAuditSink(pool).record({ ...AUDIT_BASE, traceId: "trc_imm" });

      await expect(pool.query("UPDATE audit_events SET reason = '篡改' WHERE event_id = $1", [event.eventId])).rejects.toThrow(
        /只能追加/,
      );
    });

    it("§14-5 迁移版本 2（0002_purge_hardening）已应用", async () => {
      if (pool === undefined) {
        throw new Error("连接池未初始化");
      }
      const rows = await pool.query<{ version: number; name: string }>(
        "SELECT version, name FROM schema_migrations ORDER BY version",
      );

      expect(rows.rows.map((row) => row.version)).toEqual([1, 2]);
      expect(rows.rows[1]?.name).toBe("purge_hardening");
    });

    it("迁移是幂等的：再跑一次不报错，也不重复应用", async () => {
      if (pool === undefined) {
        throw new Error("连接池未初始化");
      }
      const second = await pool.withClient((client) => migrate(client, { schema: SCHEMA }));

      expect(second.applied).toEqual([]);
      expect(second.skipped).toEqual([1, 2]);
    });

    it("checksum 变了就拒绝执行", async () => {
      if (pool === undefined) {
        throw new Error("连接池未初始化");
      }
      // 先把原始 checksum 记下来，改坏、验证、再复原，避免影响后续用例
      const original = await pool.query<{ checksum: string }>(
        "SELECT checksum FROM schema_migrations WHERE version = 1",
      );
      const checksum = original.rows[0]?.checksum;
      expect(checksum).toBeDefined();

      await pool.query("UPDATE schema_migrations SET checksum = 'tampered' WHERE version = 1");
      try {
        await expect(
          pool.withClient((client) => migrate(client, { schema: SCHEMA })),
        ).rejects.toThrow(/checksum 不一致/);
      } finally {
        await pool.query("UPDATE schema_migrations SET checksum = $1 WHERE version = 1", [checksum]);
      }
    });

    it("§14-5 PUBLIC 不再能执行 purge_expired（只留给属主/显式授权角色）", async () => {
      if (pool === undefined) {
        throw new Error("连接池未初始化");
      }
      const acl = await pool.query<{ proacl: string[] | null }>(
        `SELECT p.proacl::text[] AS proacl
           FROM pg_proc p
           JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = $1 AND p.proname = 'purge_expired'`,
        [SCHEMA],
      );
      const aclText = (acl.rows[0]?.proacl ?? []).join(",");

      // REVOKE 之后 ACL 里不应再有 "=X/" 这种"给 PUBLIC 的 EXECUTE"
      expect(aclText).not.toMatch(/(^|,)=X\//);
    });

    it("§14-5 purge_expired 不删 uncertain 记录（过期也保留，等人工核对）", async () => {
      if (pool === undefined) {
        throw new Error("连接池未初始化");
      }
      await pool.query("TRUNCATE audit_events, idempotency_records");

      const store = new PostgresIdempotencyStore(pool);
      // 起点给到 2 小时前、ttl 1 小时：expires_at 落在 1 小时前，一定已过期。
      // 数据库与应用可能不在同一台机器上（本机实测差约 1 秒），余量要给足。
      const expired = new Date(Date.now() - 7_200_000);

      // 一条 succeeded（过期）、一条 uncertain（过期）
      await store.claim({
        scope: { ...SCOPE, idempotencyKey: "k-succeeded" },
        requestDigest: "d1",
        traceId: "trc_ok",
        leaseMs: 60_000,
        ttlMs: 3_600_000,
        now: expired,
      });
      await store.complete({ ...SCOPE, idempotencyKey: "k-succeeded" }, { ok: true }, "trc_ok");

      await store.claim({
        scope: { ...SCOPE, idempotencyKey: "k-uncertain" },
        requestDigest: "d2",
        traceId: "trc_lost",
        leaseMs: 60_000,
        ttlMs: 3_600_000,
        now: expired,
      });
      await store.markUncertain({ ...SCOPE, idempotencyKey: "k-uncertain" }, "trc_lost");

      await pool.query("SELECT * FROM purge_expired()");

      expect(await store.get({ ...SCOPE, idempotencyKey: "k-succeeded" })).toBeNull();
      expect(await store.get({ ...SCOPE, idempotencyKey: "k-uncertain" })).not.toBeNull();
      expect((await store.get({ ...SCOPE, idempotencyKey: "k-uncertain" }))?.state).toBe(
        "uncertain",
      );
    });

    it("purge_expired 按保留期删审计、按过期时间删幂等记录", async () => {
      if (pool === undefined) {
        throw new Error("连接池未初始化");
      }
      await pool.query("TRUNCATE audit_events, idempotency_records");

      const audit = new PostgresAuditSink(pool);
      // 一条已过期、一条未过期。
      // 余量给到 1 小时：数据库与应用可能不在同一台机器上，两边的时钟有几十毫秒到
      // 一两秒的偏移是常态（本机实测约 1.1 秒），拿 1 秒做边界会偶发失败。
      await audit.record({
        ...AUDIT_BASE,
        traceId: "trc_old",
        retentionUntil: new Date(Date.now() - 3_600_000),
      });
      await audit.record({
        ...AUDIT_BASE,
        traceId: "trc_new",
        retentionUntil: new Date(Date.now() + 86_400_000),
      });

      const store = new PostgresIdempotencyStore(pool);
      await store.claim({
        scope: SCOPE,
        requestDigest: "d",
        traceId: "trc_old",
        leaseMs: 60_000,
        ttlMs: 60_000,
        now: new Date(Date.now() - 3_600_000),
      });

      const result = await pool.query<{ audit_deleted: string; idempotency_deleted: string }>(
        "SELECT * FROM purge_expired()",
      );

      expect(Number(result.rows[0]?.audit_deleted)).toBe(1);
      expect(Number(result.rows[0]?.idempotency_deleted)).toBe(1);
      expect((await audit.list()).map((event) => event.traceId)).toEqual(["trc_new"]);
    });
  });
});
