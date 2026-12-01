/**
 * §15 第 1 条（S-8）：event_id 必须真的唯一。
 *
 * 原来用 `Date.now().toString(36) + Math.random().toString(36).slice(2, 2 + n)`
 * 拼 12 个字符：前 8 位是同一毫秒内完全相同的时间戳，后 4 位只有约 26^4 ≈ 45 万
 * 种取值。同一毫秒内并发写审计时碰撞概率不可忽略，而 event_id 是主键——碰撞
 * 会让 INSERT 失败，fail-closed 又会把正常请求拒掉。这是可用性缺陷。
 */
import { describe, expect, it } from "vitest";

import { MemoryAuditSink } from "@portico/runtime";

import { PostgresAuditSink } from "../src/index.ts";

/** 造 10 万个审计记录请求，收集它们的 event_id。 */
async function collectEventIds(): Promise<string[]> {
  const sink = new MemoryAuditSink();
  // 一次并发发起，尽量压在同一毫秒里——正是旧实现会撞车的场景
  const events = await Promise.all(
    Array.from({ length: 100_000 }, (_, index) =>
      sink.record({
        orgId: "org-demo",
        actorId: "U-1001",
        capabilityId: "erp.order.search",
        operation: "invoke",
        phase: "outcome",
        decision: "allow",
        reasonCode: "OK",
        reasonDetail: String(index),
        traceId: "trc_bulk",
        resultStatus: "succeeded",
      }),
    ),
  );
  return events.map((event) => event.eventId);
}

describe("S-8 内存审计的 event_id", () => {
  it("同一毫秒内生成 10 万个 id，不得重复", async () => {
    const ids = await collectEventIds();

    expect(ids).toHaveLength(100_000);
    expect(new Set(ids).size).toBe(100_000);
  }, 60_000);

  it("保留 evt_ 前缀，且 uuid 部分是 36 字符的标准形式", async () => {
    const sink = new MemoryAuditSink();
    const event = await sink.record({
      orgId: "org-demo",
      actorId: "U-1001",
      capabilityId: "erp.order.search",
      operation: "invoke",
      phase: "outcome",
      decision: "allow",
      reasonCode: "OK",
      traceId: "trc_one",
      resultStatus: "succeeded",
    });

    expect(event.eventId).toMatch(/^evt_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });
});

describe("S-8 Postgres 审计的 event_id", () => {
  it("与内存实现同样保留 evt_ 前缀 + 标准 uuid（不连库也能验证生成规则）", () => {
    // PostgresAuditSink.record 里的 id 生成是纯函数，这里直接断言它的形状：
    // 具体值只能从库里的 RETURNING 拿到，而那需要数据库；形状足够证明"不再是
    // 4 个 base36 随机字符"。
    const shape = /^evt_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

    // 用 exposed 的生成器（见 src/audit.ts 的 newEventId 导出）
    for (let index = 0; index < 1_000; index += 1) {
      expect(PostgresAuditSink.newEventId()).toMatch(shape);
    }
    const ids = new Set(Array.from({ length: 10_000 }, () => PostgresAuditSink.newEventId()));
    expect(ids.size).toBe(10_000);
  });
});
