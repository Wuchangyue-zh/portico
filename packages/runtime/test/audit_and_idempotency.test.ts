/**
 * 审计与幂等存储的接口测试。
 *
 * 同一套用例要能跑两种实现：内存实现（这里）与 Postgres 实现
 * （`packages/store-postgres/test/` 复用同一组断言）。所以断言只依赖
 * `AuditSink` / `IdempotencyStore` 两个接口，不碰实现的内部结构。
 */
import { describe, expect, it } from "vitest";

import {
  MemoryAuditSink,
  MemoryIdempotencyStore,
  leaseExpired,
  memoryEvents,
  retentionDeadline,
  type AuditRecordInput,
  type IdempotencyScope,
} from "../src/index.ts";

const BASE_AUDIT: AuditRecordInput = {
  orgId: "org-demo",
  actorId: "U-1001",
  capabilityId: "erp.order.search",
  capabilityVersion: "1.2.0",
  operation: "invoke",
  phase: "outcome",
  resourceId: "ORD-1000",
  decision: "allow",
  reason: "ok",
  traceId: "trc_test_1",
  resultStatus: "succeeded",
  latencyMs: 12,
};

const SCOPE: IdempotencyScope = {
  orgId: "org-demo",
  actorId: "U-1001",
  capabilityId: "crm.customer.update_note",
  idempotencyKey: "key-1",
};

describe("MemoryAuditSink", () => {
  it("记录一条事件，字段原样保留", async () => {
    const sink = new MemoryAuditSink();
    const event = await sink.record(BASE_AUDIT);

    expect(event.eventId).toMatch(/^evt_/);
    expect(event.phase).toBe("outcome");
    expect(event.capabilityVersion).toBe("1.2.0");
    expect(event.resultStatus).toBe("succeeded");
    expect(event.occurredAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
    expect(event.retentionUntil).toBeNull();
  });

  it("按 trace 查询", async () => {
    const sink = new MemoryAuditSink();
    await sink.record({ ...BASE_AUDIT, traceId: "trc_a" });
    await sink.record({ ...BASE_AUDIT, traceId: "trc_b" });

    expect((await sink.findByTrace("trc_a")).length).toBe(1);
    expect((await sink.findByTrace("trc_missing")).length).toBe(0);
  });

  it("list 支持按调用人与 decision 过滤，并支持 limit", async () => {
    const sink = new MemoryAuditSink();
    await sink.record({ ...BASE_AUDIT, actorId: "U-1001" });
    await sink.record({ ...BASE_AUDIT, actorId: "U-1002", decision: "deny" });
    await sink.record({ ...BASE_AUDIT, actorId: "U-1001", decision: "deny" });

    expect((await sink.list({ actorId: "U-1001" })).length).toBe(2);
    expect((await sink.list({ decision: "deny" })).length).toBe(2);
    expect((await sink.list({ actorId: "U-1001", decision: "deny" })).length).toBe(1);
    expect((await sink.list({ limit: 1 })).length).toBe(1);
  });

  it("只追加：接口上没有 update/delete", () => {
    const sink = new MemoryAuditSink();
    const surface = Object.getOwnPropertyNames(Object.getPrototypeOf(sink));

    expect(surface).not.toContain("update");
    expect(surface).not.toContain("delete");
    expect(surface).not.toContain("remove");
  });

  it("memoryEvents 只接受内存实现", () => {
    const sink = new MemoryAuditSink();
    expect(memoryEvents(sink)).toEqual([]);

    const foreign = {
      record: (): Promise<never> => Promise.reject(new Error("x")),
      findByTrace: (): Promise<never[]> => Promise.resolve([]),
      list: (): Promise<never[]> => Promise.resolve([]),
    };
    expect(() => memoryEvents(foreign)).toThrow(/不是内存实现/);
  });
});

describe("retentionDeadline", () => {
  const now = new Date("2026-11-30T00:00:00.000Z");

  it("按天数算出截止时间", () => {
    expect(retentionDeadline(180, now)?.toISOString()).toBe("2027-05-29T00:00:00.000Z");
  });

  it("缺失、null 或非正数时返回 null（沿用组织策略）", () => {
    for (const value of [undefined, null, 0, -1, Number.NaN, "180"]) {
      expect(retentionDeadline(value, now), String(value)).toBeNull();
    }
  });
});

describe("MemoryIdempotencyStore", () => {
  const claimInput = {
    scope: SCOPE,
    requestDigest: "digest-1",
    traceId: "trc_first",
    leaseMs: 60_000,
    ttlMs: 24 * 60 * 60 * 1000,
  };

  it("第一次占位成功，第二次拿到已有记录", async () => {
    const store = new MemoryIdempotencyStore();

    const first = await store.claim(claimInput);
    const second = await store.claim(claimInput);

    expect(first.kind).toBe("claimed");
    expect(second.kind).toBe("existing");
    expect(second.record.state).toBe("in_progress");
    expect(second.record.traceId).toBe("trc_first");
  });

  it("按调用人隔离：换一个 actor 就是另一条记录", async () => {
    const store = new MemoryIdempotencyStore();
    await store.claim(claimInput);

    const other = await store.claim({
      ...claimInput,
      scope: { ...SCOPE, actorId: "U-1002" },
    });

    expect(other.kind).toBe("claimed");
    expect(await store.get({ ...SCOPE, actorId: "U-1002" })).not.toBeNull();
  });

  it("complete 保存响应，release 删除占位，markUncertain 不再返回响应", async () => {
    const store = new MemoryIdempotencyStore();
    await store.claim(claimInput);
    await store.complete(SCOPE, { new_version: 4 });

    const done = await store.get(SCOPE);
    expect(done?.state).toBe("succeeded");
    expect(done?.response).toEqual({ new_version: 4 });

    await store.markUncertain(SCOPE);
    const uncertain = await store.get(SCOPE);
    expect(uncertain?.state).toBe("uncertain");
    expect(uncertain?.response).toBeNull();

    await store.release(SCOPE);
    expect(await store.get(SCOPE)).toBeNull();
  });

  it("对不存在的记录 complete 会抛错（不能悄悄当成功）", async () => {
    const store = new MemoryIdempotencyStore();

    await expect(store.complete(SCOPE, {})).rejects.toThrow(/不存在/);
  });

  it("leaseExpired 只在 in_progress 且超过 lockedUntil 时为真", async () => {
    const store = new MemoryIdempotencyStore();
    const claimed = await store.claim({ ...claimInput, now: new Date("2026-11-30T00:00:00Z") });

    expect(leaseExpired(claimed.record, new Date("2026-11-30T00:00:30Z"))).toBe(false);
    expect(leaseExpired(claimed.record, new Date("2026-11-30T00:01:01Z"))).toBe(true);

    await store.complete(SCOPE, {});
    const done = await store.get(SCOPE);
    if (done === null) {
      throw new Error("complete 之后应该还有记录");
    }
    // 已完成的不再受租约影响
    expect(leaseExpired(done, new Date("2030-01-01T00:00:00Z"))).toBe(false);
  });
});
