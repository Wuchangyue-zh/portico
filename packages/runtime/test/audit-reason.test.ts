/**
 * §16.2：审计原因码的取值守卫。
 *
 * 一条测试遍历网关的**所有**出口，断言写入的 reasonCode 都在固定清单里。
 * 之所以要遍历而不是抽查：漏一个出口，监控里就会出现一个没人认识的取值，
 * 而"按原因码聚合拒答"正是这张表存在的理由。
 */
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { AuditUnavailable, loadContract, CapabilityContract } from "@portico/contract";

import {
  AUDIT_REASON_CODES,
  AUDIT_REASON_CODE_PATTERN,
  AUDIT_REASON_CODE_VALUES,
  AdapterRegistry,
  CapabilityRegistry,
  ExecutionContext,
  Forbidden,
  LocalGateway,
  MemoryAuditSink,
  ValidationError,
  clampReasonDetail,
  isAuditReasonCode,
  memoryEvents,
  reasonCodeFromErrorCode,
  type AuditEvent,
  type AuditSink,
} from "../src/index.ts";
import { EXAMPLES, NOV_RANGE, actorFor, makeIdp } from "./fixtures.ts";

const ERP_ID = "erp.order.search";
const CRM_ID = "crm.customer.update_note";
const NOTE = { customer_id: "C-1001", note: "跟进", expected_version: 3 };

/** 审计写入必然失败：用来逼出审计相关的出口。 */
class FailingAuditSink implements AuditSink {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- 接口签名要求带参数
  record(_input: unknown): Promise<never> {
    return Promise.reject(new Error("审计库不可用"));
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

/** 计数适配器。 */
class Ok {
  readonly ref: string;
  calls = 0;
  constructor(ref: string) {
    this.ref = ref;
  }
  // eslint-disable-next-line @typescript-eslint/require-await -- 计数即可
  async execute(ctx: ExecutionContext): Promise<Record<string, unknown>> {
    if (ctx.params["note"] === "boom") {
      throw new TypeError("上游驱动炸了");
    }
    if (ctx.params["note"] === "forbidden") {
      throw new Forbidden("客户不存在或不在你的负责范围内");
    }
    return { ok: true, new_version: 4 };
  }
}

function makeGateway(options: { audit?: AuditSink; crmTimeoutMs?: number } = {}): {
  gateway: LocalGateway;
  audit: AuditSink;
  erp: Ok;
  crm: Ok;
} {
  const erp = new Ok("adapter://erp/rest-v2");
  const crm = new Ok("adapter://crm/rest-v1");
  const adapters = new AdapterRegistry();
  adapters.register(erp);
  adapters.register(crm);

  const registry = new CapabilityRegistry();
  const crmRaw = loadContract(join(EXAMPLES, "crm.customer.update_note.json")).raw;
  registry.registerAll([loadContract(join(EXAMPLES, "erp.order.search.json"))], {
    publish: true,
  });
  registry.register(
    new CapabilityContract({
      ...crmRaw,
      status: "published",
      ...(options.crmTimeoutMs === undefined ? {} : { timeout_ms: options.crmTimeoutMs }),
    }),
  );

  const audit = options.audit ?? new MemoryAuditSink();
  return { gateway: new LocalGateway(registry, adapters, audit), audit, erp, crm };
}

/** 收集一次调用写下的所有审计事件。 */
async function eventsOf(
  audit: AuditSink,
  run: () => Promise<unknown>,
): Promise<AuditEvent[]> {
  const before = new Set(
    (audit instanceof MemoryAuditSink ? audit.events : []).map((event) => event.eventId),
  );
  await run().catch(() => undefined);
  if (!(audit instanceof MemoryAuditSink)) {
    return [];
  }
  return audit.events.filter((event) => !before.has(event.eventId));
}

describe("AUDIT_REASON_CODES 清单本身", () => {
  it("14 个取值，全部符合数据库的 CHECK 正则", () => {
    expect(AUDIT_REASON_CODE_VALUES.size).toBe(14);
    for (const code of AUDIT_REASON_CODE_VALUES) {
      expect(AUDIT_REASON_CODE_PATTERN.test(code), code).toBe(true);
    }
  });

  it("isAuditReasonCode 认清单内、拒清单外", () => {
    expect(isAuditReasonCode("OK")).toBe(true);
    for (const bad of ["ok", "NOT_A_CODE", "", "MANUAL_RESOLVE"]) {
      expect(isAuditReasonCode(bad), bad).toBe(false);
    }
  });

  it("clampReasonDetail 截断到 500 字符", () => {
    expect(clampReasonDetail(undefined)).toBeUndefined();
    expect(clampReasonDetail("short")).toBe("short");
    expect(clampReasonDetail("x".repeat(501))).toHaveLength(500);
  });

  it("错误码到原因码的映射覆盖全部错误码", () => {
    // 契约里的每个错误码都要有落点，不能有"未映射"的黑洞
    const codes = [
      "INTERNAL",
      "UNAUTHORIZED",
      "FORBIDDEN",
      "VALIDATION_ERROR",
      "VERSION_CONFLICT",
      "UPSTREAM_UNAVAILABLE",
      "RATE_LIMITED",
      "IDEMPOTENCY_CONFLICT",
      "INVALID_CONTRACT",
      "AUDIT_UNAVAILABLE",
    ];
    for (const code of codes) {
      expect(isAuditReasonCode(reasonCodeFromErrorCode(code)), code).toBe(true);
    }
  });
});

describe("§16.2 网关所有出口写入的 reasonCode 都在清单里", () => {
  it("遍历出口：每一个都只写清单内的取值，且 reason 列 = detail ?? code", async () => {
    const actor = actorFor(makeIdp(), "U-1001");
    const intern = actorFor(makeIdp(), "U-1003");
    const collected: AuditEvent[] = [];

    const run = async (
      label: string,
      setup: () => { gateway: LocalGateway; audit: AuditSink },
      action: (gateway: LocalGateway) => Promise<unknown>,
    ): Promise<void> => {
      const { gateway, audit } = setup();
      const events = await eventsOf(audit, () => action(gateway));
      expect(events.length, label).toBeGreaterThan(0);
      collected.push(...events);
    };

    // 1. 正常只读
    await run("只读成功", makeGateway, (gateway) => gateway.invoke(actor, ERP_ID, NOV_RANGE));
    // 2. 正常写入（attempt + outcome）
    await run("写入成功", makeGateway, (gateway) =>
      gateway.invoke(actor, CRM_ID, NOTE, { idempotencyKey: "ex-1" }),
    );
    // 3. 能力不可见（resolve 层）
    await run("能力不可见", makeGateway, (gateway) =>
      gateway.invoke(intern, CRM_ID, NOTE, { idempotencyKey: "ex-2" }),
    );
    // 4. policy 拒绝
    await run("policy 拒绝", makeGateway, (gateway) =>
      gateway.invoke(actor, ERP_ID, { ...NOV_RANGE, region: "north-china" }),
    );
    // 5. 入参校验失败
    await run("入参校验失败", makeGateway, (gateway) =>
      gateway.invoke(actor, ERP_ID, { ...NOV_RANGE, page_size: "x" }),
    );
    // 6. 缺幂等键
    await run("缺幂等键", makeGateway, (gateway) => gateway.invoke(actor, CRM_ID, NOTE));
    // 7. 幂等键格式非法
    await run("幂等键非法", makeGateway, (gateway) =>
      gateway.invoke(actor, CRM_ID, NOTE, { idempotencyKey: "has space" }),
    );
    // 8. 适配器抛非 PorticoError
    await run("非 PorticoError", makeGateway, (gateway) =>
      gateway.invoke(actor, CRM_ID, { ...NOTE, note: "boom" }, { idempotencyKey: "ex-3" }),
    );
    // 9. 适配器业务拒绝
    await run("业务拒绝", makeGateway, (gateway) =>
      gateway.invoke(actor, CRM_ID, { ...NOTE, note: "forbidden" }, { idempotencyKey: "ex-4" }),
    );
    // 10. 适配器缺失
    await run(
      "适配器缺失",
      () => {
        const registry = new CapabilityRegistry();
        registry.registerAll([loadContract(join(EXAMPLES, "erp.order.search.json"))], {
          publish: true,
        });
        const audit = new MemoryAuditSink();
        return { gateway: new LocalGateway(registry, new AdapterRegistry(), audit), audit };
      },
      (gateway) => gateway.invoke(actor, ERP_ID, NOV_RANGE),
    );
    // 11. 重放
    await run(
      "重放",
      () => {
        const made = makeGateway();
        return made;
      },
      async (gateway) => {
        await gateway.invoke(actor, CRM_ID, NOTE, { idempotencyKey: "ex-5" });
        return gateway.invoke(actor, CRM_ID, NOTE, { idempotencyKey: "ex-5" });
      },
    );
    // 12. 幂等键冲突（同键不同参数）
    await run(
      "幂等冲突",
      () => makeGateway(),
      async (gateway) => {
        await gateway.invoke(actor, CRM_ID, NOTE, { idempotencyKey: "ex-6" });
        return gateway.invoke(
          actor,
          CRM_ID,
          { ...NOTE, note: "换了内容" },
          { idempotencyKey: "ex-6" },
        );
      },
    );
    // 13. 超时（结果未知）
    await run(
      "超时",
      () => makeGateway({ crmTimeoutMs: 100 }),
      (gateway) =>
        gateway.invoke(
          actor,
          CRM_ID,
          { ...NOTE, note: "slow" },
          { idempotencyKey: "ex-7" },
        ),
    );
    // 14. 审计写不进去（outcome fail-closed）
    await run(
      "审计失败",
      () => {
        const audit = new MemoryAuditSink();
        // 让第 2 次写入失败：第 1 次是 attempt
        let calls = 0;
        const flaky: AuditSink = {
          record: (input) => {
            calls += 1;
            return calls >= 2
              ? Promise.reject(new Error("审计库不可用"))
              : audit.record(input);
          },
          findByTrace: (traceId) => audit.findByTrace(traceId),
          list: (query) => audit.list(query),
        };
        const made = makeGateway({ audit: flaky });
        return { gateway: made.gateway, audit };
      },
      (gateway) => gateway.invoke(actor, CRM_ID, NOTE, { idempotencyKey: "ex-8" }),
    );

    // 核心断言：所有事件的 reasonCode 都在清单里
    const bad = collected.filter(
      (event) => event.reasonCode === null || !isAuditReasonCode(event.reasonCode),
    );
    expect(
      bad.map((event) => ({ reasonCode: event.reasonCode, capability: event.capabilityId })),
    ).toEqual([]);

    // reason 列（废弃）必须等于 detail ?? code
    for (const event of collected) {
      expect(event.reason).toBe(event.reasonDetail ?? event.reasonCode);
    }

    // 覆盖到的出口要足够多（防止遍历本身漏掉分支）
    const seen = new Set(collected.map((event) => event.reasonCode));
    for (const required of [
      "OK",
      "FORBIDDEN",
      "VALIDATION_ERROR",
      "CAPABILITY_UNAVAILABLE",
      "IDEMPOTENCY_CONFLICT",
      "IDEMPOTENT_REPLAY",
      "UPSTREAM_UNAVAILABLE",
      "INTERNAL",
      // 注意：AUDIT_UNAVAILABLE **不可能**出现在审计表里——它正是"审计写不进去"
      // 的那个错误，所以按定义没有审计。它只在 reasonCodeFromErrorCode 的映射里
      // 存在（用于把内部错误归到原因码），上面那条"错误码全覆盖"用例守着它。
    ]) {
      expect(seen.has(required), `没覆盖到出口 ${required}`).toBe(true);
    }
  }, 30_000);
});

describe("§16.2 reason_detail 不放原始入参", () => {
  it("policy 的解释进 detail，但不含请求里的原值以外的技术细节", async () => {
    const { gateway, audit } = makeGateway();
    const actor = actorFor(makeIdp(), "U-1001");

    await gateway
      .invoke(actor, ERP_ID, { ...NOV_RANGE, region: "north-china" })
      .catch(() => undefined);

    const forbidden = memoryEvents(audit).find(
      (event) => event.reasonCode === AUDIT_REASON_CODES.FORBIDDEN,
    );
    expect(forbidden?.reasonDetail).toContain("超出授权范围");
    // 不落整份入参：detail 里不该出现日期区间
    expect(forbidden?.reasonDetail).not.toContain("2026-11-01");
  });

  it("超长 detail 被截断到 500", async () => {
    const sink = new MemoryAuditSink();
    const event = await sink.record({
      orgId: "org-demo",
      actorId: "U-1001",
      capabilityId: ERP_ID,
      operation: "invoke",
      phase: "outcome",
      decision: "allow",
      reasonCode: AUDIT_REASON_CODES.OK,
      reasonDetail: "x".repeat(900),
      traceId: "trc_clamp",
      resultStatus: "succeeded",
    });

    expect(event.reasonDetail).toHaveLength(500);
  });
});

describe("§16.2 已知的错误类型仍然按类型抛出", () => {
  it("各出口抛出的错误类型与原因码一一对应", async () => {
    const actor = actorFor(makeIdp(), "U-1001");
    const intern = actorFor(makeIdp(), "U-1003");
    const { gateway } = makeGateway();

    await expect(gateway.invoke(intern, CRM_ID, NOTE, { idempotencyKey: "t1" })).rejects.toBeInstanceOf(
      Forbidden,
    );
    await expect(gateway.invoke(actor, ERP_ID, { ...NOV_RANGE, page_size: "x" })).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(gateway.invoke(actor, CRM_ID, NOTE)).rejects.toBeInstanceOf(ValidationError);

    // 审计失败 -> AuditUnavailable
    const failing = makeGateway({ audit: new FailingAuditSink() });
    await expect(
      failing.gateway.invoke(actor, CRM_ID, NOTE, { idempotencyKey: "t2" }),
    ).rejects.toBeInstanceOf(AuditUnavailable);
  }, 20_000);
});
