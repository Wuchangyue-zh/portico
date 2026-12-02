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

      // 0003 之后，前两个版本仍然在
      expect(rows.rows.map((row) => row.version).slice(0, 2)).toEqual([1, 2]);
      expect(rows.rows[1]?.name).toBe("purge_hardening");
    });

    it("迁移是幂等的：再跑一次不报错，也不重复应用", async () => {
      if (pool === undefined) {
        throw new Error("连接池未初始化");
      }
      const second = await pool.withClient((client) => migrate(client, { schema: SCHEMA }));

      expect(second.applied).toEqual([]);
      expect(second.skipped).toEqual([1, 2, 3, 4, 5, 6, 7]);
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

      await pool.query("SELECT * FROM purge_expired($1)", [180]);

      expect(await store.get({ ...SCOPE, idempotencyKey: "k-succeeded" })).toBeNull();
      expect(await store.get({ ...SCOPE, idempotencyKey: "k-uncertain" })).not.toBeNull();
      expect((await store.get({ ...SCOPE, idempotencyKey: "k-uncertain" }))?.state).toBe(
        "uncertain",
      );
    });

    it("purge_expired 删审计、按过期时间删幂等记录（0003 的新签名）", async () => {
      if (pool === undefined) {
        throw new Error("连接池未初始化");
      }
      await pool.query("TRUNCATE audit_events, idempotency_records");

      const audit = new PostgresAuditSink(pool);
      // 0003 起删除条件是 GREATEST(契约到期, occurred_at + 组织默认) < now()，
      // 所以这里要让 occurred_at 也足够老，否则"组织默认 180 天"会把它们留住。
      // 余量给足：数据库与应用可能不在同一台机器上（本机实测差约 1 秒）。
      const old = new Date(Date.now() - 400 * 86_400_000);
      await audit.record({
        ...AUDIT_BASE,
        traceId: "trc_old",
        occurredAt: old,
        retentionUntil: new Date(old.getTime() + 86_400_000 * 30),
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
        "SELECT * FROM purge_expired($1)",
        [180],
      );

      expect(Number(result.rows[0]?.audit_deleted)).toBe(1);
      // 0004 起过期的 in_progress 不再删除（M-3），这条种子是 in_progress，
      // 所以 idempotency_deleted 是 0
      expect(Number(result.rows[0]?.idempotency_deleted)).toBe(0);
      expect((await audit.list()).map((event) => event.traceId)).toEqual(["trc_new"]);
    });
  });

describe("16.1 / 16.2 / 16.3：迁移 0003", () => {
  it("0003 已应用，版本为 [1, 2, 3]", async () => {
    if (pool === undefined) {
      throw new Error("连接池未初始化");
    }
    const rows = await pool.query<{ version: number; name: string }>(
      "SELECT version, name FROM schema_migrations ORDER BY version",
    );

    // 0004 之后，前三个版本仍然在
    expect(rows.rows.map((row) => row.version).slice(0, 3)).toEqual([1, 2, 3]);
    expect(rows.rows[2]?.name).toBe("audit_reason_and_reconcile");
  });

  it("对已有库重复迁移是幂等的", async () => {
    if (pool === undefined) {
      throw new Error("连接池未初始化");
    }
    const again = await pool.withClient((client) => migrate(client, { schema: SCHEMA }));

    expect(again.applied).toEqual([]);
    expect(again.skipped).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it("audit_events 多了 reason_code 与 reason_detail，且带 CHECK", async () => {
    if (pool === undefined) {
      throw new Error("连接池未初始化");
    }
    const columns = await pool.query<{ column_name: string; is_nullable: string }>(
      `SELECT column_name, is_nullable FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = 'audit_events'
        ORDER BY ordinal_position`,
      [SCHEMA],
    );
    const names = columns.rows.map((row) => row.column_name);
    expect(names).toContain("reason_code");
    expect(names).toContain("reason_detail");
    // 两列都可空：旧代码仍能写入（先迁移、再升级代码）
    for (const column of columns.rows) {
      if (column.column_name === "reason_code" || column.column_name === "reason_detail") {
        expect(column.is_nullable, column.column_name).toBe("YES");
      }
    }

    const audit = new PostgresAuditSink(pool);
    // 合法取值可以写入
    await expect(
      audit.record({ ...AUDIT_BASE, traceId: "trc_reason_ok", reasonCode: "OK" }),
    ).resolves.toBeDefined();
    // 违反正则的取值被数据库拒绝
    await expect(
      audit.record({ ...AUDIT_BASE, traceId: "trc_reason_bad", reasonCode: "lower_case" }),
    ).rejects.toThrow(/reason_code|check/i);
    // 超过 500 字符的 detail：写入口先截断（与内存实现一致），落库成功
    const clamped = await audit.record({
      ...AUDIT_BASE,
      traceId: "trc_detail_long",
      reasonCode: "OK",
      reasonDetail: "x".repeat(501),
    });
    expect(clamped.reasonDetail).toHaveLength(500);

    // 数据库的 CHECK 仍然生效：绕过应用直接用 SQL 写 501 字符会被拒
    await expect(
      pool.query(
        `INSERT INTO audit_events (event_id, occurred_at, org_id, actor_id, capability_id,
           operation, phase, decision, reason, reason_code, reason_detail, trace_id,
           result_status, latency_ms)
         VALUES ('evt_raw', now(), 'o', 'a', 'c', 'invoke', 'outcome', 'allow', 'x', 'OK', $1, 'trc_raw', 'succeeded', 0)`,
        ["x".repeat(501)],
      ),
    ).rejects.toThrow(/reason_detail|check/i);
  });

  it("state 的 CHECK 放宽到包含 resolved_executed", async () => {
    if (pool === undefined) {
      throw new Error("连接池未初始化");
    }
    const constraint = await pool.query<{ def: string }>(
      `SELECT pg_get_constraintdef(c.oid) AS def
         FROM pg_constraint c
         JOIN pg_class t ON t.oid = c.conrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = $1 AND t.relname = 'idempotency_records' AND c.contype = 'c'`,
      [SCHEMA],
    );
    const defs = constraint.rows.map((row) => row.def).join("\n");
    expect(defs).toContain("resolved_executed");
  });

  it("purge_expired 的新签名带默认保留天数参数", async () => {
    if (pool === undefined) {
      throw new Error("连接池未初始化");
    }
    const fn = await pool.query<{ args: string }>(
      `SELECT pg_get_function_arguments(p.oid) AS args
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = $1 AND p.proname = 'purge_expired'`,
      [SCHEMA],
    );

    expect(fn.rows).toHaveLength(1);
    expect(fn.rows[0]?.args).toContain("integer");
    // M-4：0004 起故意不给默认值，无参调用必须失败
    expect(fn.rows[0]?.args).not.toContain("DEFAULT");
  });
});

describe("16.1 purge_expired 的 GREATEST 规则", () => {
  /** 造一条审计：occurred_at 是 N 天前，契约保留期 retentionDays（null 表示沿用组织策略）。 */
  async function seedAudit(options: {
    traceId: string;
    ageDays: number;
    retentionDays: number | null;
  }): Promise<void> {
    if (pool === undefined) {
      throw new Error("连接池未初始化");
    }
    const occurredAt = new Date(Date.now() - options.ageDays * 86_400_000);
    await new AuditSinkForSeed(pool).record({
      ...AUDIT_BASE,
      traceId: options.traceId,
      occurredAt,
      retentionUntil:
        options.retentionDays === null
          ? null
          : new Date(occurredAt.getTime() + options.retentionDays * 86_400_000),
    });
  }

  it("契约 30 天 + 组织默认 180 天：第 31 天不删，第 181 天才删", async () => {
    if (pool === undefined) {
      throw new Error("连接池未初始化");
    }
    await pool.query("TRUNCATE audit_events, idempotency_records");

    // 契约 30 天（已过期）、组织 180 天（未过期）→ GREATEST 取 180 天 → 保留
    await seedAudit({ traceId: "trc_day31", ageDays: 31, retentionDays: 30 });
    // 两条都已过期（契约 30 天、组织 180 天）→ 删除
    await seedAudit({ traceId: "trc_day181", ageDays: 181, retentionDays: 30 });
    // 契约未声明（NULL）→ 只看组织默认；150 天未过期 → 保留
    await seedAudit({ traceId: "trc_null_150", ageDays: 150, retentionDays: null });
    // 契约未声明、200 天 → 组织默认也已过期 → 删除
    await seedAudit({ traceId: "trc_null_200", ageDays: 200, retentionDays: null });

    const result = await pool.query<{ audit_deleted: string }>(
      "SELECT * FROM purge_expired($1)",
      [180],
    );

    expect(Number(result.rows[0]?.audit_deleted)).toBe(2);
    const left = await pool.query<{ trace_id: string }>(
      "SELECT trace_id FROM audit_events ORDER BY trace_id",
    );
    expect(left.rows.map((row) => row.trace_id)).toEqual(["trc_day31", "trc_null_150"]);
  });

  it("契约保留期比组织默认更长时，按契约的较长者保留", async () => {
    if (pool === undefined) {
      throw new Error("连接池未初始化");
    }
    await pool.query("TRUNCATE audit_events, idempotency_records");

    // 契约 365 天、组织 180 天、age 200 → 契约还没到 → 保留
    await seedAudit({ traceId: "trc_long_contract", ageDays: 200, retentionDays: 365 });
    // 契约 1 天、组织 180 天、age 200 → 两者都过期 → 删除
    await seedAudit({ traceId: "trc_short_contract", ageDays: 200, retentionDays: 1 });

    await pool.query("SELECT * FROM purge_expired($1)", [180]);

    const left = await pool.query<{ trace_id: string }>("SELECT trace_id FROM audit_events");
    expect(left.rows.map((row) => row.trace_id)).toEqual(["trc_long_contract"]);
  });

  it("uncertain 仍然不删；succeeded 与 resolved_executed 过期后删", async () => {
    if (pool === undefined) {
      throw new Error("连接池未初始化");
    }
    await pool.query("TRUNCATE audit_events, idempotency_records");

    const active = pool;
    const store = new PostgresIdempotencyStore(active);
    const longAgo = new Date(Date.now() - 7_200_000);

    const seed = async (key: string, state: "succeeded" | "uncertain" | "resolved_executed"): Promise<void> => {
      await store.claim({
        scope: { ...SCOPE, idempotencyKey: key },
        requestDigest: `d-${key}`,
        traceId: `trc_${key}`,
        leaseMs: 60_000,
        ttlMs: 3_600_000,
        now: longAgo,
      });
      if (state === "succeeded") {
        await store.complete({ ...SCOPE, idempotencyKey: key }, { ok: true }, `trc_${key}`);
        return;
      }
      await store.markUncertain({ ...SCOPE, idempotencyKey: key }, `trc_${key}`);
      if (state === "resolved_executed") {
        // 直接用 SQL 置成人工核对后的状态（resolve CLI 在下一步实现）
        await active.query(
          `UPDATE idempotency_records SET state = 'resolved_executed'
            WHERE idempotency_key = $1`,
          [key],
        );
      }
    };

    await seed("k-succeeded", "succeeded");
    await seed("k-uncertain", "uncertain");
    await seed("k-resolved", "resolved_executed");

    await pool.query("SELECT * FROM purge_expired($1)", [180]);

    expect(await store.get({ ...SCOPE, idempotencyKey: "k-succeeded" })).toBeNull();
    expect(await store.get({ ...SCOPE, idempotencyKey: "k-resolved" })).toBeNull();
    const uncertain = await store.get({ ...SCOPE, idempotencyKey: "k-uncertain" });
    expect(uncertain?.state).toBe("uncertain");
  });
});

  describe("§17 0004：purge 与 in_progress", () => {
    it("迁移版本为 [1,2,3,4]，再跑一次是幂等的", async () => {
      if (pool === undefined) {
        throw new Error("连接池未初始化");
      }
      const rows = await pool.query<{ version: number; name: string }>(
        "SELECT version, name FROM schema_migrations ORDER BY version",
      );
      expect(rows.rows.map((row) => row.version)).toEqual([1, 2, 3, 4, 5, 6, 7]);
      expect(rows.rows[3]?.name).toBe("purge_strict");

      const again = await pool.withClient((client) => migrate(client, { schema: SCHEMA }));
      expect(again.applied).toEqual([]);
      expect(again.skipped).toEqual([1, 2, 3, 4, 5, 6, 7]);
    }, 60_000);

    it("M-3 过期的 in_progress 记录不被删除（与 uncertain 一样只能人工处理）", async () => {
      if (pool === undefined) {
        throw new Error("连接池未初始化");
      }
      await pool.query("TRUNCATE audit_events, idempotency_records");

      const store = new PostgresIdempotencyStore(pool);
      const longAgo = new Date(Date.now() - 7_200_000);

      // 模拟"适配器执行后、complete 之前崩溃"
      await store.claim({
        scope: { ...SCOPE, idempotencyKey: "k-stuck" },
        requestDigest: "d-stuck",
        traceId: "trc_stuck",
        leaseMs: 60_000,
        ttlMs: 3_600_000,
        now: longAgo,
      });

      await pool.query("SELECT * FROM purge_expired($1)", [180]);

      const stuck = await store.get({ ...SCOPE, idempotencyKey: "k-stuck" });
      expect(stuck).not.toBeNull();
      expect(stuck?.state).toBe("in_progress");
    }, 60_000);

    it("M-4 无参调用 purge_expired 已经不存在", async () => {
      if (pool === undefined) {
        throw new Error("连接池未初始化");
      }
      await expect(pool.query("SELECT * FROM purge_expired()")).rejects.toThrow(/does not exist/i);
    }, 30_000);

    it("M-4 参数为 NULL / 0 / -1 / 3651 时报错，什么也不删", async () => {
      if (pool === undefined) {
        throw new Error("连接池未初始化");
      }
      await pool.query("TRUNCATE audit_events, idempotency_records");
      const old = new Date(Date.now() - 400 * 86_400_000);
      await new PostgresAuditSink(pool).record({
        ...AUDIT_BASE,
        traceId: "trc_m4",
        occurredAt: old,
        retentionUntil: new Date(old.getTime() + 86_400_000),
      });

      for (const value of [null, 0, -1, 3651]) {
        await expect(
          pool.query("SELECT * FROM purge_expired($1)", [value]),
          String(value),
        ).rejects.toThrow(/purge_expired|保留天数/);
      }

      const left = await pool.query<{ trace_id: string }>("SELECT trace_id FROM audit_events");
      expect(left.rows.map((row) => row.trace_id)).toEqual(["trc_m4"]);
    }, 60_000);

    it("B-1 数据层兜底：0004 把已有 resolved_executed 的 locked_until 推到 expires_at", async () => {
      if (pool === undefined) {
        throw new Error("连接池未初始化");
      }
      await pool.query("TRUNCATE audit_events, idempotency_records");

      // 模拟"旧版本写入的 resolved_executed"：locked_until 停在很久以前
      const store = new PostgresIdempotencyStore(pool);
      const longAgo = new Date(Date.now() - 7_200_000);
      await store.claim({
        scope: { ...SCOPE, idempotencyKey: "k-legacy-resolved" },
        requestDigest: "d-legacy",
        traceId: "trc_legacy",
        leaseMs: 60_000,
        ttlMs: 3_600_000,
        now: longAgo,
      });
      await pool.query(
        `UPDATE idempotency_records
            SET state = 'resolved_executed',
                locked_until = $1::timestamptz,
                expires_at = $2::timestamptz
          WHERE idempotency_key = 'k-legacy-resolved'`,
        [longAgo, new Date(Date.now() + 86_400_000)],
      );

      // 迁移里是同一句；这里显式跑一次，验证它可重复且结果正确
      await pool.query(
        `UPDATE idempotency_records
            SET locked_until = GREATEST(locked_until, expires_at)
          WHERE state = 'resolved_executed'`,
      );

      const row = await pool.query<{ locked_until: Date; expires_at: Date }>(
        `SELECT locked_until, expires_at FROM idempotency_records
          WHERE idempotency_key = 'k-legacy-resolved'`,
      );
      expect(row.rows[0]?.locked_until.getTime()).toBe(row.rows[0]?.expires_at.getTime());
    }, 60_000);
  });

});

/** 只为造数据用的薄包装：让 seed 代码读起来短一点。 */
class AuditSinkForSeed {
  readonly #pool: StorePool;
  constructor(pool: StorePool) {
    this.#pool = pool;
  }
  record(input: Parameters<PostgresAuditSink["record"]>[0]): Promise<unknown> {
    return new PostgresAuditSink(this.#pool).record(input);
  }
}
