/**
 * §16.3：uncertain 记录的人工核对。
 *
 * 这是唯一会**主动改变幂等记录状态**的运维动作，所以每一条都按最严处理：
 *   - 只能作用于 uncertain；其它状态一律拒绝；
 *   - resolve 与审计写入必须在同一个事务里，审计写失败就整体回滚；
 *   - `list` 的输出里不能出现参数或响应内容（运维不需要、也不该看到业务数据）。
 */
import { describe, expect, it } from "vitest";

import {
  reconcileList,
  reconcileResolve,
  type ClaimInput,
  type ClaimResult,
  type IdempotencyRecord,
  type IdempotencyScope,
  type IdempotencyStore,
} from "@portico/runtime";
import type { AuditSink, AuditRecordInput } from "@portico/runtime";

/** 内存实现 + 可控的失败注入：用来验证"审计失败则整体回滚"。 */
class TestStore implements IdempotencyStore {
  readonly records = new Map<string, IdempotencyRecord>();
  failOn: "delete" | "update" | null = null;

  #key(scope: IdempotencyScope): string {
    return [scope.orgId, scope.actorId, scope.capabilityId, scope.idempotencyKey].join("\u0000");
  }

  seed(record: IdempotencyRecord): void {
    this.records.set(this.#key(record.scope), record);
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- 接口要求 Promise
  async claim(input: ClaimInput): Promise<ClaimResult> {
    const existing = this.records.get(this.#key(input.scope));
    if (existing !== undefined) {
      return { kind: "existing", record: existing };
    }
    throw new Error("测试不涉及新占位");
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- 接口要求 Promise
  async complete(): Promise<boolean> {
    return false;
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- 接口要求 Promise
  async release(): Promise<boolean> {
    if (this.failOn === "delete") {
      throw new Error("delete 失败");
    }
    return false;
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- 接口要求 Promise
  async markUncertain(): Promise<boolean> {
    return false;
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- 接口要求 Promise
  async get(scope: IdempotencyScope): Promise<IdempotencyRecord | null> {
    return this.records.get(this.#key(scope)) ?? null;
  }

  /** 内存版"事务"：先快照，抛错就恢复。与 PG 的 BEGIN/ROLLBACK 语义等价。 */
  async withTransaction<T>(run: () => Promise<T>): Promise<T> {
    const snapshot = new Map(this.records);
    try {
      return await run();
    } catch (error) {
      this.records.clear();
      for (const [key, value] of snapshot) {
        this.records.set(key, value);
      }
      throw error;
    }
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

  // ---- 人工核对专用的两步（PG 实现在同一个事务里做） ----
  // eslint-disable-next-line @typescript-eslint/require-await -- 接口要求 Promise
  async deleteUncertain(scope: IdempotencyScope): Promise<boolean> {
    if (this.failOn === "delete") {
      throw new Error("delete 失败");
    }
    const key = this.#key(scope);
    const existing = this.records.get(key);
    if (existing?.state !== "uncertain") {
      return false;
    }
    this.records.delete(key);
    return true;
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- 接口要求 Promise
  async markResolvedExecuted(scope: IdempotencyScope, ttlMs: number): Promise<boolean> {
    const key = this.#key(scope);
    const existing = this.records.get(key);
    if (existing?.state !== "uncertain") {
      return false;
    }
    this.records.set(key, {
      ...existing,
      state: "resolved_executed",
      response: null,
      expiresAt: new Date(Date.now() + ttlMs),
    });
    return true;
  }
}

class TestAudit implements AuditSink {
  readonly written: AuditRecordInput[] = [];
  fail = false;

  // eslint-disable-next-line @typescript-eslint/require-await -- 接口要求 Promise
  async record(input: AuditRecordInput): Promise<never> {
    if (this.fail) {
      throw new Error("审计写失败");
    }
    this.written.push(input);
    // 返回一个形状够用的对象即可，测试只关心 input
    return input as never;
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- 接口要求 Promise
  async findByTrace(): Promise<never[]> {
    return [];
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- 接口要求 Promise
  async list(): Promise<never[]> {
    return [];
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
    // 字段集合固定：多一个字段都算泄露面
    expect(Object.keys(row ?? {}).sort()).toEqual([
      "actorId",
      "capabilityId",
      "createdAt",
      "idempotencyKey",
      "orgId",
      "requestDigest",
      "traceId",
    ]);
    // 绝不能出现响应内容或入参。
    // 注意不能直接断言"不含 note"——capabilityId 本身就叫 update_note。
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
});

describe("reconcileResolve：not-executed", () => {
  it("删除记录，并写一条 MANUAL_RESOLVE_NOT_EXECUTED 审计", async () => {
    const store = new TestStore();
    const audit = new TestAudit();
    store.seed(uncertainRecord());

    const result = await reconcileResolve({
      store,
      audit,
      scope: SCOPE,
      as: "not-executed",
      by: "alice",
      note: "上游确认没有执行",
    });

    expect(result.applied).toBe(true);
    expect(await store.get(SCOPE)).toBeNull();
    expect(audit.written).toHaveLength(1);
    expect(audit.written[0]?.reasonCode).toBe("MANUAL_RESOLVE_NOT_EXECUTED");
    expect(audit.written[0]?.actorId).toBe("alice");
    expect(audit.written[0]?.operation).toBe("reconcile");
    expect(audit.written[0]?.reasonDetail).toContain("alice");
  });

  it("非 uncertain 状态一律拒绝，不删不改", async () => {
    for (const state of ["succeeded", "in_progress", "resolved_executed"] as const) {
      const store = new TestStore();
      const audit = new TestAudit();
      store.seed(uncertainRecord({ state }));

      const result = await reconcileResolve({
        store,
        audit,
        scope: SCOPE,
        as: "not-executed",
        by: "alice",
        note: "x",
      });

      expect(result.applied, state).toBe(false);
      expect((await store.get(SCOPE))?.state, state).toBe(state);
      expect(audit.written, state).toHaveLength(0);
    }
  });
});

describe("reconcileResolve：executed", () => {
  it("改成 resolved_executed 并把 expires_at 推到 24 小时后", async () => {
    const store = new TestStore();
    const audit = new TestAudit();
    store.seed(uncertainRecord());

    const before = Date.now();
    const result = await reconcileResolve({
      store,
      audit,
      scope: SCOPE,
      as: "executed",
      by: "alice",
      note: "上游确认已写入",
    });

    expect(result.applied).toBe(true);
    const record = await store.get(SCOPE);
    expect(record?.state).toBe("resolved_executed");
    expect(record?.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 23 * 3_600_000);
    expect(audit.written[0]?.reasonCode).toBe("MANUAL_RESOLVE_EXECUTED");
  });
});

describe("reconcileResolve：审计写失败则整体回滚", () => {
  it("not-executed：审计失败时不删除记录", async () => {
    const store = new TestStore();
    const audit = new TestAudit();
    audit.fail = true;
    store.seed(uncertainRecord());

    await expect(
      reconcileResolve({
        store,
        audit,
        scope: SCOPE,
        as: "not-executed",
        by: "alice",
        note: "x",
      }),
    ).rejects.toThrow(/审计/);

    const record = await store.get(SCOPE);
    expect(record?.state).toBe("uncertain");
  });

  it("executed：审计失败时状态不变", async () => {
    const store = new TestStore();
    const audit = new TestAudit();
    audit.fail = true;
    store.seed(uncertainRecord());

    await expect(
      reconcileResolve({ store, audit, scope: SCOPE, as: "executed", by: "alice", note: "x" }),
    ).rejects.toThrow(/审计/);

    expect((await store.get(SCOPE))?.state).toBe("uncertain");
  });
});

describe("reconcileResolve：入参校验", () => {
  it("by 与 note 必填，note 最长 500", async () => {
    const store = new TestStore();
    const audit = new TestAudit();
    store.seed(uncertainRecord());

    await expect(
      reconcileResolve({ store, audit, scope: SCOPE, as: "executed", by: "", note: "x" }),
    ).rejects.toThrow(/by/);
    await expect(
      reconcileResolve({ store, audit, scope: SCOPE, as: "executed", by: "alice", note: "" }),
    ).rejects.toThrow(/note/);
    await expect(
      reconcileResolve({
        store,
        audit,
        scope: SCOPE,
        as: "executed",
        by: "alice",
        note: "x".repeat(501),
      }),
    ).rejects.toThrow(/500/);

    // 校验失败时记录原封不动
    expect((await store.get(SCOPE))?.state).toBe("uncertain");
    expect(audit.written).toHaveLength(0);
  });
});
