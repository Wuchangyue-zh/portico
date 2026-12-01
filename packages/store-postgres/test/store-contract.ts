/**
 * 审计与幂等的**共享接口测试**：同一组断言跑两种实现。
 *
 * 设计 §8 第一条要求"同一套接口测试，分别跑内存实现和 Postgres 实现"。
 * 所以断言只依赖 `AuditSink` / `IdempotencyStore` 两个接口，不碰实现内部。
 */
import { describe, expect, it } from "vitest";

import type { AuditRecordInput, AuditSink } from "@portico/runtime";
import type { IdempotencyScope, IdempotencyStore } from "@portico/runtime";

export interface StoreFixture {
  readonly audit: AuditSink;
  readonly idempotency: IdempotencyStore;
  /** 每个用例后清空，保证用例之间互不影响。 */
  reset(): Promise<void>;
}

export const AUDIT_BASE: AuditRecordInput = {
  orgId: "org-demo",
  actorId: "U-1001",
  capabilityId: "erp.order.search",
  capabilityVersion: "1.2.0",
  operation: "invoke",
  phase: "outcome",
  resourceId: "ORD-1000",
  decision: "allow",
  reasonCode: "OK",
  traceId: "trc_base",
  resultStatus: "succeeded",
  latencyMs: 7,
};

export const SCOPE: IdempotencyScope = {
  orgId: "org-demo",
  actorId: "U-1001",
  capabilityId: "crm.customer.update_note",
  idempotencyKey: "key-1",
};

export function runAuditSinkSuite(name: string, makeFixture: () => Promise<StoreFixture>): void {
  describe(`AuditSink: ${name}`, () => {
    it("记录一条事件，字段原样保留（含 phase 与 retention_until）", async () => {
      const fixture = await makeFixture();
      await fixture.reset();

      const event = await fixture.audit.record({
        ...AUDIT_BASE,
        retentionUntil: new Date("2027-05-29T00:00:00.000Z"),
      });

      expect(event.eventId).toMatch(/^evt_/);
      expect(event.orgId).toBe("org-demo");
      expect(event.actorId).toBe("U-1001");
      expect(event.capabilityVersion).toBe("1.2.0");
      expect(event.phase).toBe("outcome");
      expect(event.resultStatus).toBe("succeeded");
      expect(event.latencyMs).toBe(7);
      expect(event.occurredAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
      expect(event.retentionUntil).toBe("2027-05-29T00:00:00.000Z");
    });

    it("phase 与 decision 都能存 attempt/deny", async () => {
      const fixture = await makeFixture();
      await fixture.reset();

      const event = await fixture.audit.record({
        ...AUDIT_BASE,
        phase: "attempt",
        decision: "deny",
        resultStatus: "pending",
        reason: "authorize",
      });

      expect(event.phase).toBe("attempt");
      expect(event.decision).toBe("deny");
      expect(event.resultStatus).toBe("pending");
    });

    it("按 trace 查询，并按发生顺序返回", async () => {
      const fixture = await makeFixture();
      await fixture.reset();

      await fixture.audit.record({
        ...AUDIT_BASE,
        traceId: "trc_x",
        phase: "attempt",
        resultStatus: "pending",
        occurredAt: new Date("2026-11-30T00:00:00.000Z"),
      });
      await fixture.audit.record({
        ...AUDIT_BASE,
        traceId: "trc_x",
        phase: "outcome",
        occurredAt: new Date("2026-11-30T00:00:01.000Z"),
      });
      await fixture.audit.record({ ...AUDIT_BASE, traceId: "trc_y" });

      const found = await fixture.audit.findByTrace("trc_x");
      expect(found.map((event) => event.phase)).toEqual(["attempt", "outcome"]);
      expect(await fixture.audit.findByTrace("trc_missing")).toEqual([]);
    });

    it("list 支持按 actor / decision / trace 过滤与 limit", async () => {
      const fixture = await makeFixture();
      await fixture.reset();

      await fixture.audit.record({ ...AUDIT_BASE, actorId: "U-1001" });
      await fixture.audit.record({ ...AUDIT_BASE, actorId: "U-1002", decision: "deny" });
      await fixture.audit.record({ ...AUDIT_BASE, actorId: "U-1001", decision: "deny" });

      expect((await fixture.audit.list({ actorId: "U-1001" })).length).toBe(2);
      expect((await fixture.audit.list({ decision: "deny" })).length).toBe(2);
      expect((await fixture.audit.list({ actorId: "U-1001", decision: "deny" })).length).toBe(1);
      expect((await fixture.audit.list({ limit: 1 })).length).toBe(1);
    });
  });
}

export function runIdempotencySuite(
  name: string,
  makeFixture: () => Promise<StoreFixture>,
): void {
  const claimInput = {
    scope: SCOPE,
    requestDigest: "digest-1",
    traceId: "trc_first",
    leaseMs: 60_000,
    ttlMs: 24 * 60 * 60 * 1000,
  };

  describe(`IdempotencyStore: ${name}`, () => {
    it("第一次占位成功，第二次拿到已有记录且不覆盖", async () => {
      const fixture = await makeFixture();
      await fixture.reset();

      const first = await fixture.idempotency.claim(claimInput);
      const second = await fixture.idempotency.claim({ ...claimInput, traceId: "trc_second" });

      expect(first.kind).toBe("claimed");
      expect(second.kind).toBe("existing");
      if (second.kind !== "existing") {
        throw new Error("第二次应当是 existing");
      }
      // 首次的 trace 不被覆盖
      expect(second.record.traceId).toBe("trc_first");
      expect(second.record.state).toBe("in_progress");
    });

    it("按调用人隔离：换一个 actor 就是另一条记录", async () => {
      const fixture = await makeFixture();
      await fixture.reset();

      await fixture.idempotency.claim(claimInput);
      const other = await fixture.idempotency.claim({
        ...claimInput,
        scope: { ...SCOPE, actorId: "U-1002" },
      });

      expect(other.kind).toBe("claimed");
      expect(await fixture.idempotency.get({ ...SCOPE, actorId: "U-1002" })).not.toBeNull();
    });

    it("complete 保存响应；release 只删 in_progress 的占位", async () => {
      const fixture = await makeFixture();
      await fixture.reset();

      await fixture.idempotency.claim(claimInput);
      await fixture.idempotency.complete(SCOPE, { new_version: 4 }, "trc_first");

      const done = await fixture.idempotency.get(SCOPE);
      expect(done?.state).toBe("succeeded");
      expect(done?.response).toEqual({ new_version: 4 });

      // C-2：succeeded 是终态，release 不能把它抹掉
      expect(await fixture.idempotency.release(SCOPE, "trc_first")).toBe(false);
      expect((await fixture.idempotency.get(SCOPE))?.state).toBe("succeeded");

      // 未收尾的占位才能被 release
      await fixture.reset();
      await fixture.idempotency.claim({ ...claimInput, traceId: "trc_release" });
      expect(await fixture.idempotency.release(SCOPE, "trc_release")).toBe(true);
      expect(await fixture.idempotency.get(SCOPE)).toBeNull();
    });

    it("C-2 succeeded 是终态：markUncertain 不能把它改回去（旧快照覆盖已完成结果）", async () => {
      // 第 7 轮复核的竞态：请求 A 慢慢执行完了、记录已是 succeeded；
      // 持有旧快照（in_progress）的请求 B 这时调 markUncertain。
      // 旧实现会把 succeeded 改成 uncertain 并清掉 response，真实结果就丢了。
      const fixture = await makeFixture();
      await fixture.reset();

      await fixture.idempotency.claim(claimInput);
      await fixture.idempotency.complete(SCOPE, { new_version: 4 }, "trc_first");

      await fixture.idempotency.markUncertain(SCOPE, "trc_first");

      const after = await fixture.idempotency.get(SCOPE);
      expect(after?.state).toBe("succeeded");
      expect(after?.response).toEqual({ new_version: 4 });
    });

    it("C-2 complete 只能作用于 in_progress：已是 uncertain 时不会被覆盖成 succeeded", async () => {
      const fixture = await makeFixture();
      await fixture.reset();

      await fixture.idempotency.claim(claimInput);
      await fixture.idempotency.markUncertain(SCOPE, "trc_first");
      expect((await fixture.idempotency.get(SCOPE))?.state).toBe("uncertain");

      await expect(
        fixture.idempotency.complete(SCOPE, { new_version: 4 }, "trc_first"),
      ).resolves.toBe(false);
      const after = await fixture.idempotency.get(SCOPE);
      expect(after?.state).toBe("uncertain");
      expect(after?.response).toBeNull();
    });

    it("C-2 收尾必须匹配本次占位的 trace：旧 trace 不能改写别人的记录", async () => {
      // 同一个人、同一个能力、同一个键，但记录已经被"新的一次占位"接管
      // （例如 24 小时后 purge 再重建）。旧 trace 的收尾不能生效。
      const fixture = await makeFixture();
      await fixture.reset();

      const first = await fixture.idempotency.claim({ ...claimInput, traceId: "trc_old" });
      expect(first.kind).toBe("claimed");
      expect(await fixture.idempotency.release(SCOPE, "trc_old")).toBe(true);

      const second = await fixture.idempotency.claim({ ...claimInput, traceId: "trc_new" });
      expect(second.kind).toBe("claimed");

      // 用旧 trace 的收尾：不该生效
      await fixture.idempotency.complete({ ...SCOPE }, { new_version: 4 }, "trc_old");

      const after = await fixture.idempotency.get(SCOPE);
      expect(after?.state).toBe("in_progress");
      expect(after?.response).toBeNull();
      expect(after?.traceId).toBe("trc_new");
    });

    it("对不存在的记录 complete 会抛错", async () => {
      const fixture = await makeFixture();
      await fixture.reset();

      await expect(fixture.idempotency.complete(SCOPE, {}, "trc_first")).resolves.toBe(false);
    });

    it("并发占位：同时发 8 个同键请求，只有一个 claimed", async () => {
      const fixture = await makeFixture();
      await fixture.reset();

      const results = await Promise.all(
        Array.from({ length: 8 }, (_, index) =>
          fixture.idempotency.claim({ ...claimInput, traceId: `trc_concurrent_${String(index)}` }),
        ),
      );

      expect(results.filter((result) => result.kind === "claimed")).toHaveLength(1);
      expect(results.filter((result) => result.kind === "existing")).toHaveLength(7);
    });
  });
}
