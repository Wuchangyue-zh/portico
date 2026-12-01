/**
 * §16.3 / §17：uncertain 记录的人工核对 —— 内存实现的语义测试。
 *
 * 这一层测的是"规则"，与数据库无关：
 *   - 只能作用于 uncertain；
 *   - 改记录与写审计在同一个事务里，审计写失败就整体回滚；
 *   - `list` 不泄露业务内容；
 *   - M-7 的入参限制与 reason_detail 格式。
 *
 * PG 实现的原子性（真 BEGIN/ROLLBACK、max:1 连接池、CLI 端到端）在
 * `packages/store-postgres/test/postgres-reconcile.test.ts`。
 */
import { describe, expect, it } from "vitest";

import {
  RECONCILE_BY_MAX_LENGTH,
  RECONCILE_NOTE_MAX_LENGTH,
  reconcileList,
  reconcileResolve,
  type AuditRecordInput,
  type IdempotencyRecord,
  type IdempotencyScope,
  type ReconcileStore,
  type ReconcileTx,
} from "../src/index.ts";

/** 内存实现 + 可控失败注入：验证"审计失败则整体回滚"。 */
class TestStore implements ReconcileStore {
  readonly records = new Map<string, IdempotencyRecord>();
  readonly audits: AuditRecordInput[] = [];
  failAudit = false;
  failUpdate = false;

  #key(scope: IdempotencyScope): string {
    return [scope.orgId, scope.actorId, scope.capabilityId, scope.idempotencyKey].join("\u0000");
  }

  seed(record: IdempotencyRecord): void {
    this.records.set(this.#key(record.scope), record);
  }

  get(scope: IdempotencyScope): IdempotencyRecord | null {
    return this.records.get(this.#key(scope)) ?? null;
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- 接口要求 Promise
  async listNeedingAttention(options: {
    readonly orgId?: string;
    readonly olderThanDays?: number;
    readonly now?: Date;
  }): Promise<IdempotencyRecord[]> {
    const now = options.now ?? new Date();
    const cutoff =
      options.olderThanDays === undefined
        ? null
        : new Date(now.getTime() - options.olderThanDays * 86_400_000);
    return [...this.records.values()].filter((record) => {
      if (options.orgId !== undefined && record.scope.orgId !== options.orgId) {
        return false;
      }
      const needsAttention =
        record.state === "uncertain" ||
        (record.state === "in_progress" && record.lockedUntil.getTime() <= now.getTime());
      if (!needsAttention) {
        return false;
      }
      return cutoff === null || record.createdAt.getTime() <= cutoff.getTime();
    });
  }

  /**
   * 内存版事务：把三个操作绑定到同一个快照范围，抛错就整体恢复。
   *
   * 与 PG 的 BEGIN/ROLLBACK 语义等价。三个操作做成闭包而不是对外方法，
   * 调用方只能通过 tx 改数据。
   */
  async withTransaction<T>(run: (tx: ReconcileTx) => Promise<T>): Promise<T> {
    const snapshot = new Map(this.records);
    const auditSnapshot = this.audits.length;
    const tx: ReconcileTx = {
      // eslint-disable-next-line @typescript-eslint/require-await -- 接口要求 Promise
      deleteUncertain: (scope: IdempotencyScope): Promise<boolean> => {
        if (this.failUpdate) {
          throw new Error("delete 失败");
        }
        const key = this.#key(scope);
        const existing = this.records.get(key);
        if (existing?.state !== "uncertain") {
          return Promise.resolve(false);
        }
        this.records.delete(key);
        return Promise.resolve(true);
      },
      // eslint-disable-next-line @typescript-eslint/require-await -- 接口要求 Promise
      markResolvedExecuted: (scope: IdempotencyScope, ttlMs: number): Promise<boolean> => {
        if (this.failUpdate) {
          throw new Error("update 失败");
        }
        const key = this.#key(scope);
        const existing = this.records.get(key);
        if (existing?.state !== "uncertain") {
          return Promise.resolve(false);
        }
        const expiresAt = new Date(Date.now() + ttlMs);
        this.records.set(key, {
          ...existing,
          state: "resolved_executed",
          response: null,
          // B-1 数据层兜底：locked_until 与 expires_at 一起推后
          lockedUntil: expiresAt,
          expiresAt,
        });
        return Promise.resolve(true);
      },
      // eslint-disable-next-line @typescript-eslint/require-await -- 接口要求 Promise
      recordAudit: (input: AuditRecordInput): Promise<void> => {
        if (this.failAudit) {
          return Promise.reject(new Error("审计写失败"));
        }
        this.audits.push(input);
        return Promise.resolve();
      },
    };

    try {
      return await run(tx);
    } catch (error) {
      this.records.clear();
      for (const [key, value] of snapshot) {
        this.records.set(key, value);
      }
      this.audits.length = auditSnapshot;
      throw error;
    }
  }
}

const SCOPE = {
  orgId: "org-demo",
  actorId: "U-1001",
  capabilityId: "crm.customer.update_note",
  idempotencyKey: "key-1",
};

function uncertainRecord(overrides: Partial<IdempotencyRecord> = {}): IdempotencyRecord {
  const now = new Date();
  return {
    scope: SCOPE,
    requestDigest: "digest-1",
    state: "uncertain",
    response: null,
    traceId: "trc_lost",
    createdAt: now,
    lockedUntil: now,
    expiresAt: new Date(now.getTime() + 86_400_000),
    ...overrides,
  };
}

const BY = "alice";
const NOTE = "上游确认没有执行";
const OS_USER = "deploy";

describe("reconcileList", () => {
  it("只列出 uncertain 与已过期的 in_progress", async () => {
    const store = new TestStore();
    const now = Date.now();
    store.seed(uncertainRecord({ scope: { ...SCOPE, idempotencyKey: "u1" } }));
    store.seed(
      uncertainRecord({
        scope: { ...SCOPE, idempotencyKey: "expired" },
        state: "in_progress",
        lockedUntil: new Date(now - 3_600_000),
      }),
    );
    store.seed(
      uncertainRecord({
        scope: { ...SCOPE, idempotencyKey: "running" },
        state: "in_progress",
        lockedUntil: new Date(now + 3_600_000),
      }),
    );
    store.seed(
      uncertainRecord({ scope: { ...SCOPE, idempotencyKey: "done" }, state: "succeeded" }),
    );

    const rows = await reconcileList(store, { orgId: "org-demo" });

    expect(rows.map((row) => row.idempotencyKey).sort()).toEqual(["expired", "u1"]);
  });

  it("输出里没有参数与响应内容，只有四列主键 + trace + 时间 + digest", async () => {
    const store = new TestStore();
    store.seed(uncertainRecord());

    const rows = await reconcileList(store, { orgId: "org-demo" });
    const row = rows[0];

    expect(row).toBeDefined();
    expect(Object.keys(row ?? {}).sort()).toEqual([
      "actorId",
      "capabilityId",
      "createdAt",
      "idempotencyKey",
      "orgId",
      "requestDigest",
      "traceId",
    ]);
    // 注意不能直接断言"不含 note"——capabilityId 本身就叫 update_note
    const serialized = JSON.stringify(row);
    expect(serialized).not.toContain("new_version");
    expect(serialized).not.toContain("customer_id");
    expect(serialized).not.toContain("跟进");
  });

  it("olderThanDays 过滤：只留超过阈值的", async () => {
    const store = new TestStore();
    const now = Date.now();
    store.seed(
      uncertainRecord({
        scope: { ...SCOPE, idempotencyKey: "old" },
        createdAt: new Date(now - 10 * 86_400_000),
      }),
    );
    store.seed(
      uncertainRecord({
        scope: { ...SCOPE, idempotencyKey: "fresh" },
        createdAt: new Date(now - 86_400_000),
      }),
    );

    const rows = await reconcileList(store, { orgId: "org-demo", olderThanDays: 7 });
    expect(rows.map((row) => row.idempotencyKey)).toEqual(["old"]);
  });

  it("olderThanDays 非法（NaN / 负数 / 小数）直接报错", async () => {
    const store = new TestStore();

    for (const value of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY]) {
      await expect(reconcileList(store, { olderThanDays: value }), String(value)).rejects.toThrow(
        /older-than/,
      );
    }
  });
});

describe("reconcileResolve：not-executed", () => {
  it("删除记录，并写一条 MANUAL_RESOLVE_NOT_EXECUTED 审计", async () => {
    const store = new TestStore();
    store.seed(uncertainRecord());

    const result = await reconcileResolve({
      store,
      scope: SCOPE,
      as: "not-executed",
      by: BY,
      note: NOTE,
      osUser: OS_USER,
    });

    expect(result.applied).toBe(true);
    expect(store.get(SCOPE)).toBeNull();
    expect(store.audits).toHaveLength(1);
    expect(store.audits[0]?.reasonCode).toBe("MANUAL_RESOLVE_NOT_EXECUTED");
    expect(store.audits[0]?.actorId).toBe(BY);
    expect(store.audits[0]?.operation).toBe("reconcile");
    // M-7②：固定格式，by / os_user / note 三段都在
    expect(store.audits[0]?.reasonDetail).toBe(`by=${BY}; os_user=${OS_USER}; note=${NOTE}`);
  });

  it("非 uncertain 状态一律拒绝，不删不改", async () => {
    for (const state of ["succeeded", "in_progress", "resolved_executed"] as const) {
      const store = new TestStore();
      store.seed(uncertainRecord({ state }));

      const result = await reconcileResolve({
        store,
        scope: SCOPE,
        as: "not-executed",
        by: BY,
        note: NOTE,
        osUser: OS_USER,
      });

      expect(result.applied, state).toBe(false);
      expect(store.get(SCOPE)?.state, state).toBe(state);
      expect(store.audits, state).toHaveLength(0);
    }
  });
});

describe("reconcileResolve：executed", () => {
  it("改成 resolved_executed，并把 expires_at 与 locked_until 一起推后（B-1 数据层兜底）", async () => {
    const store = new TestStore();
    store.seed(uncertainRecord());

    const before = Date.now();
    const result = await reconcileResolve({
      store,
      scope: SCOPE,
      as: "executed",
      by: BY,
      note: NOTE,
      osUser: OS_USER,
    });

    expect(result.applied).toBe(true);
    const record = store.get(SCOPE);
    expect(record?.state).toBe("resolved_executed");
    expect(record?.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 23 * 3_600_000);
    // 关键：locked_until 必须与 expires_at 一致，否则旧代码会把它当成
    // "租约已过期的 in_progress"，进入 markUncertain → 重读 → 递归（B-1）
    expect(record?.lockedUntil.getTime()).toBe(record?.expiresAt.getTime());
    expect(store.audits[0]?.reasonCode).toBe("MANUAL_RESOLVE_EXECUTED");
  });
});

describe("reconcileResolve：审计写失败则整体回滚", () => {
  it("not-executed：审计失败时不删除记录", async () => {
    const store = new TestStore();
    store.failAudit = true;
    store.seed(uncertainRecord());

    await expect(
      reconcileResolve({
        store,
        scope: SCOPE,
        as: "not-executed",
        by: BY,
        note: NOTE,
        osUser: OS_USER,
      }),
    ).rejects.toThrow(/审计/);

    expect(store.get(SCOPE)?.state).toBe("uncertain");
    expect(store.audits).toHaveLength(0);
  });

  it("executed：审计失败时状态不变", async () => {
    const store = new TestStore();
    store.failAudit = true;
    store.seed(uncertainRecord());

    await expect(
      reconcileResolve({
        store,
        scope: SCOPE,
        as: "executed",
        by: BY,
        note: NOTE,
        osUser: OS_USER,
      }),
    ).rejects.toThrow(/审计/);

    expect(store.get(SCOPE)?.state).toBe("uncertain");
  });

  it("改记录本身失败时也回滚，审计不会被写进去", async () => {
    const store = new TestStore();
    store.failUpdate = true;
    store.seed(uncertainRecord());

    await expect(
      reconcileResolve({
        store,
        scope: SCOPE,
        as: "executed",
        by: BY,
        note: NOTE,
        osUser: OS_USER,
      }),
    ).rejects.toThrow(/update/);

    expect(store.get(SCOPE)?.state).toBe("uncertain");
    expect(store.audits).toHaveLength(0);
  });
});

describe("reconcileResolve：入参校验（M-7）", () => {
  it("by / note 必填", async () => {
    const store = new TestStore();
    store.seed(uncertainRecord());

    await expect(
      reconcileResolve({ store, scope: SCOPE, as: "executed", by: "", note: NOTE, osUser: OS_USER }),
    ).rejects.toThrow(/by/);
    await expect(
      reconcileResolve({ store, scope: SCOPE, as: "executed", by: BY, note: "", osUser: OS_USER }),
    ).rejects.toThrow(/note/);

    expect(store.get(SCOPE)?.state).toBe("uncertain");
    expect(store.audits).toHaveLength(0);
  });

  it("note 上限是 400（从 500 降下来）", async () => {
    const store = new TestStore();
    store.seed(uncertainRecord());

    expect(RECONCILE_NOTE_MAX_LENGTH).toBe(400);
    await expect(
      reconcileResolve({
        store,
        scope: SCOPE,
        as: "executed",
        by: BY,
        note: "x".repeat(401),
        osUser: OS_USER,
      }),
    ).rejects.toThrow(/400/);

    // 恰好 400 可以通过（总长不超 500）
    await expect(
      reconcileResolve({
        store,
        scope: SCOPE,
        as: "executed",
        by: BY,
        note: "x".repeat(400),
        osUser: OS_USER,
      }),
    ).resolves.toBeDefined();
  });

  it("by 上限 64 且只允许 [A-Za-z0-9._@-]", async () => {
    const store = new TestStore();
    store.seed(uncertainRecord());

    expect(RECONCILE_BY_MAX_LENGTH).toBe(64);
    for (const by of ["x".repeat(65), "has space", "有中文", "semi;colon", "new\nline"]) {
      await expect(
        reconcileResolve({ store, scope: SCOPE, as: "executed", by, note: NOTE, osUser: OS_USER }),
        JSON.stringify(by),
      ).rejects.toThrow(/by/);
    }

    // 允许的字符集可以通过
    await expect(
      reconcileResolve({
        store,
        scope: SCOPE,
        as: "executed",
        by: "ops.alice_1@corp-x",
        note: NOTE,
        osUser: OS_USER,
      }),
    ).resolves.toBeDefined();
  });

  it("reason_detail 超过 500 时直接报错，而不是拼接后截断", async () => {
    const store = new TestStore();
    store.seed(uncertainRecord());

    // by 64 + os_user 64 + note 400 → 3+64+10+64+7+400 = 548 > 500
    const error = await reconcileResolve({
      store,
      scope: SCOPE,
      as: "executed",
      by: "b".repeat(64),
      note: "n".repeat(400),
      osUser: "o".repeat(64),
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("500");
    // 回滚：记录不变，没有审计
    expect(store.get(SCOPE)?.state).toBe("uncertain");
    expect(store.audits).toHaveLength(0);
  });

  it("os_user 截到 64；缺失时记 unknown", async () => {
    const store = new TestStore();
    store.seed(uncertainRecord({ scope: { ...SCOPE, idempotencyKey: "k-os" } }));

    const long = await reconcileResolve({
      store,
      scope: { ...SCOPE, idempotencyKey: "k-os" },
      as: "executed",
      by: BY,
      note: NOTE,
      osUser: "o".repeat(80),
    });
    expect(long.operator.osUser).toHaveLength(64);
    expect(store.audits.at(-1)?.reasonDetail).toContain(`os_user=${"o".repeat(64)}`);

    store.seed(uncertainRecord({ scope: { ...SCOPE, idempotencyKey: "k-none" } }));
    const none = await reconcileResolve({
      store,
      scope: { ...SCOPE, idempotencyKey: "k-none" },
      as: "executed",
      by: BY,
      note: NOTE,
      osUser: undefined,
    });
    expect(none.operator.osUser).toBe("unknown");
  });
});
