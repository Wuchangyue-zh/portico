/**
 * P06 阻断项：绕过前端也不能越权，且不能靠报错差异枚举能力目录。
 *
 * 两个攻击面：
 *     1. 拿到网关地址后直接调用，跳过 Portal 的一切前端校验
 *     2. 靠"报错不同"区分"能力存在但你没权限"和"能力不存在"
 *
 * 对应 poc-python-final:poc/tests/test_p06_bypass_and_enumeration.py（5 项）。
 */
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { loadContract } from "@portico/contract";
import {
  AdapterRegistry,
  Auditor,
  CapabilityRegistry,
  Directory,
  Forbidden,
  IdentityProvider,
  LocalGateway,
  memoryEvents,
} from "@portico/runtime";

import { MockErpAdapter } from "../src/erp.ts";
import { EXAMPLES, NOV_RANGE, makeWorld } from "./fixtures.ts";

const WRITE_NOTE = { customer_id: "C-1001", note: "越权写入尝试", expected_version: 3 };

describe("test_p06_bypass_and_enumeration.py", () => {
  it("test_direct_gateway_call_without_permission_is_denied", async () => {
    // 实习生没有 CRM 写权限，直接打网关也必须被拒。
    const { gateway, actorIntern } = makeWorld();

    await expect(
      gateway.invoke(actorIntern, "crm.customer.update_note", WRITE_NOTE, {
        idempotencyKey: "attacker-key-1",
      }),
    ).rejects.toBeInstanceOf(Forbidden);
  });

  it("test_hidden_and_missing_capability_are_indistinguishable", async () => {
    // 「存在但无权」与「不存在」必须返回完全一样的信息，否则可用于枚举目录。
    const { gateway, actorIntern } = makeWorld();
    const messages: string[] = [];

    // 存在，但实习生无权（无 crm.customer.write）
    const existing = await gateway
      .invoke(actorIntern, "crm.customer.update_note", WRITE_NOTE, { idempotencyKey: "k1" })
      .catch((cause: unknown) => cause);
    messages.push((existing as Error).message);

    // 完全不存在的能力
    const missing = await gateway
      .invoke(actorIntern, "erp.payroll.dump_all", { anything: 1 })
      .catch((cause: unknown) => cause);
    messages.push((missing as Error).message);

    expect(messages[0]).toBe(messages[1]);
    expect(existing).toBeInstanceOf(Forbidden);
    expect(missing).toBeInstanceOf(Forbidden);
  });

  it("test_discovery_does_not_leak_unauthorized_capabilities", () => {
    // 实习生只能看见 ERP 查询，看不见任何 CRM 能力。
    const { gateway, actorIntern } = makeWorld();

    const visible = gateway.discover(actorIntern).map((summary) => summary.capability_id);

    expect(visible).toContain("erp.order.search");
    expect(visible.some((capabilityId) => capabilityId.startsWith("crm."))).toBe(false);
  });

  it("test_denied_calls_are_audited", async () => {
    // 拒绝必须留痕——审计的一半价值在记录"谁被拒了、为什么"。
    const { gateway, actorIntern } = makeWorld();

    await expect(
      gateway.invoke(actorIntern, "crm.customer.update_note", WRITE_NOTE, {
        idempotencyKey: "k2",
      }),
    ).rejects.toBeInstanceOf(Forbidden);

    const denials = memoryEvents(gateway.auditor).filter((e) => e.decision === "deny");
    const last = denials[denials.length - 1];

    expect(denials.length).toBeGreaterThan(0); // 越权尝试未被记录，出事后无法追溯
    expect(last?.actorId).toBe("U-1003");
    expect(last?.decision).toBe("deny");
    // 拒绝的理由必须能区分"没权限/不存在"与"策略拒绝"：
    // 前者在 _resolve 里就拒了，reason 固定为 capability_unavailable。
    expect(last?.capabilityId).toBe("crm.customer.update_note");
    // §16.2：原因码统一成大写常量；reason 列（废弃）也等于它
    expect(last?.reasonCode).toBe("CAPABILITY_UNAVAILABLE");
    expect(last?.reason).toBe("CAPABILITY_UNAVAILABLE");
    expect(last?.resultStatus).toBe("rejected");
  });

  it("test_unpublished_capability_is_invisible_and_uncallable", async () => {
    // draft 状态的能力既不出现也不可调——发布是一道真实的闸门。
    const registry = new CapabilityRegistry();
    registry.register(
      loadContract(join(EXAMPLES, "erp.order.search.json")),
      // 注意：未 publish
    );
    const adapters = new AdapterRegistry();
    adapters.register(new MockErpAdapter());
    const gateway = new LocalGateway(registry, adapters, new Auditor());

    const directory = new Directory();
    directory.defineRole("r", { permissions: ["erp.order.read"], scope: { region: ["south-china"] } });
    directory.registerSubject("U-1", { displayName: "t", orgId: "o" });
    directory.assign("U-1", "r");
    const idp = new IdentityProvider(directory, "k");
    const actor = idp.authenticate(idp.issue("U-1"));

    expect(gateway.discover(actor)).toEqual([]);
    await expect(gateway.invoke(actor, "erp.order.search", NOV_RANGE)).rejects.toBeInstanceOf(
      Forbidden,
    );
  });
});
