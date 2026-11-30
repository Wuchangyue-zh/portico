/**
 * 写入语义：幂等、乐观锁、越权拒绝、审计闭环。
 *
 * 写操作是这套系统最容易出事的地方，也是"自动执行不加审批"这个决定唯一的
 * 底气来源——如果幂等和版本控制不可靠，就必须回到人工审批，那产品价值就没了。
 *
 * 对应 poc-python-final:poc/tests/test_write_semantics.py（8 项）。
 */
import { describe, expect, it } from "vitest";

import {
  Forbidden,
  memoryEvents,
  IdempotencyConflict,
  ValidationError,
  VersionConflict,
} from "@portico/runtime";

import { makeWorld } from "./fixtures.ts";

const NOTE = {
  customer_id: "C-1001",
  note: "已沟通续约意向，下周提供报价。",
  expected_version: 3,
};

describe("test_write_semantics.py", () => {
  it("test_write_succeeds_within_scope", async () => {
    // 华南销售改自己负责的客户，直接执行，不需人工审批，但要留审计。
    const { gateway, actorSouth, crm } = makeWorld();

    const result = await gateway.invoke(actorSouth, "crm.customer.update_note", NOTE, {
      idempotencyKey: "idem-1",
    });

    expect(result.status).toBe("succeeded");
    expect(result.result["new_version"]).toBe(4);
    expect(crm.noteCount("C-1001")).toBe(1);

    const writes = memoryEvents(gateway.auditor).filter(
      (event) => event.capabilityId === "crm.customer.update_note",
    );
    const last = writes[writes.length - 1];
    expect(writes.length).toBeGreaterThan(0);
    expect(last?.decision).toBe("allow");
    expect(last?.resourceId).toBe("C-1001");
  });

  it("test_replay_with_same_key_produces_no_second_effect", async () => {
    // 同幂等键重放：返回首次结果，业务数据只变一次。
    const { gateway, actorSouth, crm } = makeWorld();

    const first = await gateway.invoke(actorSouth, "crm.customer.update_note", NOTE, {
      idempotencyKey: "idem-2",
    });
    const second = await gateway.invoke(actorSouth, "crm.customer.update_note", NOTE, {
      idempotencyKey: "idem-2",
    });

    expect(second.result).toEqual(first.result);
    expect(crm.noteCount("C-1001")).toBe(1);
    expect(crm.versionOf("C-1001")).toBe(4);
  });

  it("test_same_key_different_payload_is_conflict", async () => {
    // 同键不同意图必须拒绝，不能静默返回旧结果——那会掩盖调用方 bug。
    const { gateway, actorSouth } = makeWorld();

    await gateway.invoke(actorSouth, "crm.customer.update_note", NOTE, {
      idempotencyKey: "idem-3",
    });
    const changed = { ...NOTE, note: "完全不同的内容" };

    await expect(
      gateway.invoke(actorSouth, "crm.customer.update_note", changed, {
        idempotencyKey: "idem-3",
      }),
    ).rejects.toBeInstanceOf(IdempotencyConflict);
  });

  it("test_stale_version_is_conflict", async () => {
    const { gateway, actorSouth } = makeWorld();

    await expect(
      gateway.invoke(
        actorSouth,
        "crm.customer.update_note",
        { ...NOTE, expected_version: 1 },
        { idempotencyKey: "idem-4" },
      ),
    ).rejects.toBeInstanceOf(VersionConflict);
  });

  it("test_writing_someone_elses_customer_is_forbidden", async () => {
    // C-1002 属于华北销售，华南销售改不了。
    const { gateway, actorSouth } = makeWorld();

    await expect(
      gateway.invoke(
        actorSouth,
        "crm.customer.update_note",
        { customer_id: "C-1002", note: "越权", expected_version: 1 },
        { idempotencyKey: "idem-5" },
      ),
    ).rejects.toBeInstanceOf(Forbidden);
  });

  it("test_unknown_customer_does_not_leak_existence", async () => {
    // 不存在的客户与无权限客户返回同样的拒绝，避免枚举客户编号。
    const { gateway, actorSouth } = makeWorld();
    const messages: string[] = [];

    for (const customerId of ["C-9999", "C-1002"]) {
      const error = await gateway
        .invoke(
          actorSouth,
          "crm.customer.update_note",
          { customer_id: customerId, note: "x", expected_version: 1 },
          { idempotencyKey: `idem-${customerId}` },
        )
        .catch((cause: unknown) => cause);

      expect(error).toBeInstanceOf(Forbidden);
      messages.push((error as Error).message);
    }

    expect(messages[0]).toBe(messages[1]);
  });

  it("test_write_without_idempotency_key_rejected", async () => {
    // 写操作没幂等键直接拒绝，不给"万一他只想试一次"的机会。
    const { gateway, actorSouth } = makeWorld();

    await expect(
      gateway.invoke(actorSouth, "crm.customer.update_note", NOTE),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("test_business_rule_violation_is_not_a_permission_error", async () => {
    // 业务规则失败（时间跨度过大）要和权限失败区分开，否则 Agent 会误判为越权并停止。
    const { gateway, actorSouth } = makeWorld();

    await expect(
      gateway.invoke(actorSouth, "erp.order.search", {
        start_date: "2020-01-01",
        end_date: "2026-11-22",
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});
