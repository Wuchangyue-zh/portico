/**
 * 持久化设计 §8 的必测用例（1–6、8）。第 7、9 条需要真实数据库，在
 * `packages/store-postgres/test/postgres-store.test.ts` 里。
 *
 * 这里用内存实现 + 间谍适配器，把"网关的幂等与审计语义"单独钉死：
 * 和数据库无关，但决定了数据库里那些记录该怎么写。
 */
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { CapabilityContract, loadContract } from "@portico/contract";

import {
  AdapterRegistry,
  Auditor,
  CapabilityRegistry,
  ExecutionContext,
  Forbidden,
  IdempotencyConflict,
  LocalGateway,
  MemoryAuditSink,
  MemoryIdempotencyStore,
  UpstreamUnavailable,
  ValidationError,
  canonicalDigest,
  memoryEvents,
  AuditUnavailable,
  type Actor,
  type AuditEvent,
  type AuditQuery,
  type AuditRecordInput,
  type AuditSink,
} from "../src/index.ts";
import { EXAMPLES, NOV_RANGE, actorFor, makeDirectory, makeIdp } from "./fixtures.ts";

const CRM_ID = "crm.customer.update_note";
const ERP_ID = "erp.order.search";
const NOTE = { customer_id: "C-1001", note: "跟进", expected_version: 3 };

/** 记录调用次数的适配器：用来断言"到底执行了几次"。 */
class CountingAdapter {
  readonly ref: string;
  calls = 0;
  readonly received: Readonly<Record<string, unknown>>[] = [];

  constructor(ref: string) {
    this.ref = ref;
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- 计数即可
  async execute(ctx: ExecutionContext): Promise<Record<string, unknown>> {
    this.calls += 1;
    this.received.push({ ...ctx.params });
    return { new_version: 4, note_id: "N-1", echo: ctx.params["note"] ?? null };
  }
}

/** 只会挂在超时上的适配器：永远不 resolve。 */
class HangingAdapter {
  readonly ref: string;
  calls = 0;

  constructor(ref: string) {
    this.ref = ref;
  }

  execute(ctx: ExecutionContext): Promise<Record<string, unknown>> {
    this.calls += 1;
    return new Promise<Record<string, unknown>>((_resolve, reject) => {
      ctx.signal.addEventListener(
        "abort",
        () => {
          reject(new Error("被中止"));
        },
        { once: true },
      );
    });
  }
}

/** 先接受、后拒绝的适配器：用来模拟"明确的业务失败"。 */
class RejectingAdapter {
  readonly ref: string;
  calls = 0;
  fail = true;

  constructor(ref: string) {
    this.ref = ref;
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- 计数即可
  async execute(): Promise<Record<string, unknown>> {
    this.calls += 1;
    if (this.fail) {
      throw new Forbidden("客户不存在或不在你的负责范围内");
    }
    return { new_version: 4, note_id: "N-1" };
  }
}

/** 抛非 PorticoError 的适配器（设计 P3 的第三类失败）。 */
class ExplodingAdapter {
  readonly ref: string;

  constructor(ref: string) {
    this.ref = ref;
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- 立即抛
  async execute(): Promise<Record<string, unknown>> {
    throw new TypeError("上游驱动炸了");
  }
}

/** 审计写入必然失败的 sink，用来验证 fail-closed。 */
class FailingAuditSink implements AuditSink {
  attempts = 0;

  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- 接口签名要求带参数
  record(_input: AuditRecordInput): Promise<never> {
    this.attempts += 1;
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

/**
 * 前 `failFromCall - 1` 次正常、之后失败，且可以恢复。
 *
 * 用来精确地让"outcome 审计"失败而不影响前面的 attempt 审计。
 */
class FlakyAuditSink implements AuditSink {
  readonly #inner = new MemoryAuditSink();
  readonly #failFromCall: number;
  #calls = 0;
  #failing = true;

  constructor(options: { failFromCall: number }) {
    this.#failFromCall = options.failFromCall;
  }

  record(input: AuditRecordInput): Promise<AuditEvent> {
    this.#calls += 1;
    if (this.#failing && this.#calls >= this.#failFromCall) {
      return Promise.reject(new Error("审计库不可用"));
    }
    return this.#inner.record(input);
  }

  findByTrace(traceId: string): Promise<AuditEvent[]> {
    return this.#inner.findByTrace(traceId);
  }

  list(query?: AuditQuery): Promise<AuditEvent[]> {
    return this.#inner.list(query);
  }

  recover(): void {
    this.#failing = false;
  }
}

interface Harness {
  readonly gateway: LocalGateway;
  readonly audit: MemoryAuditSink;
  readonly store: MemoryIdempotencyStore;
  readonly actor: Actor;
}

function harnessWith(
  adapter: { readonly ref: string },
  options: { auditor?: AuditSink; registry?: CapabilityRegistry } = {},
): Harness {
  const registry = options.registry ?? defaultRegistry();
  const adapters = new AdapterRegistry();
  adapters.register(adapter as never);

  const audit = options.auditor instanceof MemoryAuditSink ? options.auditor : new MemoryAuditSink();
  const store = new MemoryIdempotencyStore();
  const gateway = new LocalGateway(
    registry,
    adapters,
    options.auditor ?? audit,
    store,
  );

  return { gateway, audit, store, actor: actorFor(makeIdp(), "U-1001") };
}

function defaultRegistry(): CapabilityRegistry {
  const registry = new CapabilityRegistry();
  registry.registerAll(
    [
      loadContract(join(EXAMPLES, "erp.order.search.json")),
      loadContract(join(EXAMPLES, "crm.customer.update_note.json")),
    ],
    { publish: true },
  );
  return registry;
}

describe("§8-1 两个并发的同键请求，只有一个真正执行", () => {
  it("同时发两个同键写入：一个成功，另一个被告知正在执行", async () => {
    const adapter = new CountingAdapter("adapter://crm/rest-v1");
    const { gateway, actor } = harnessWith(adapter);

    const results = await Promise.allSettled([
      gateway.invoke(actor, CRM_ID, NOTE, { idempotencyKey: "concurrent-1" }),
      gateway.invoke(actor, CRM_ID, NOTE, { idempotencyKey: "concurrent-1" }),
    ]);

    // 恰好一个成功
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected?.status === "rejected" ? rejected.reason : null).toBeInstanceOf(
      IdempotencyConflict,
    );
    // 适配器只被调用一次
    expect(adapter.calls).toBe(1);
  });
});

describe("§8-2 两个人用同一个幂等键互不影响", () => {
  it("同一个键在两人之间是两条独立记录，谁也看不到谁的结果", async () => {
    const adapter = new CountingAdapter("adapter://crm/rest-v1");
    const { gateway } = harnessWith(adapter);
    const idp = makeIdp();
    const south = actorFor(idp, "U-1001");
    const north = actorFor(idp, "U-1002");

    // 同一个幂等键、不同的人：两次都真正执行（各有一条记录），
    // 而不是第二个人拿到第一个人的缓存结果
    const first = await gateway.invoke(south, CRM_ID, { ...NOTE, note: "南区的备注" }, {
      idempotencyKey: "shared-key",
    });
    const second = await gateway.invoke(north, CRM_ID, { ...NOTE, note: "北区的备注" }, {
      idempotencyKey: "shared-key",
    });

    expect(adapter.calls).toBe(2);
    // 各自拿回自己那次的结果（适配器把 note 原样回显）
    expect(first.result["echo"]).toBe("南区的备注");
    expect(second.result["echo"]).toBe("北区的备注");

    // 两条记录彼此独立
    const southRecord = await gateway.idempotencyStore.get({
      orgId: south.orgId,
      actorId: south.subjectId,
      capabilityId: CRM_ID,
      idempotencyKey: "shared-key",
    });
    const northRecord = await gateway.idempotencyStore.get({
      orgId: north.orgId,
      actorId: north.subjectId,
      capabilityId: CRM_ID,
      idempotencyKey: "shared-key",
    });
    expect(southRecord?.response).not.toEqual(northRecord?.response);

    // 重放各自拿到自己的那份
    const southReplay = await gateway.invoke(south, CRM_ID, { ...NOTE, note: "南区的备注" }, {
      idempotencyKey: "shared-key",
    });
    expect(southReplay.result["echo"]).toBe("南区的备注");
    expect(adapter.calls).toBe(2);
  });
});

describe("§8-3 权限撤销后，重放被拒绝", () => {
  it("撤掉角色之后，同一个键不能再重放出结果", async () => {
    const adapter = new CountingAdapter("adapter://crm/rest-v1");
    const directory = makeDirectory();
    const idp = makeIdp(directory);
    const registry = defaultRegistry();
    const { gateway } = harnessWith(adapter, { registry });

    const actor = actorFor(idp, "U-1001");
    await gateway.invoke(actor, CRM_ID, NOTE, { idempotencyKey: "revoke-1" });

    // 撤销写权限，再用同一个键重放
    directory.revoke("U-1001", "sales_south");
    const afterRevoke = directory.resolve("U-1001");

    const error = await gateway
      .invoke(afterRevoke, CRM_ID, NOTE, { idempotencyKey: "revoke-1" })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Forbidden);
    // 适配器没有再执行
    expect(adapter.calls).toBe(1);
  });
});

describe("§8-4 适配器超时后，重放返回 UPSTREAM_UNAVAILABLE 且不重新执行", () => {
  it("超时把记录标成 uncertain，重放不再执行", async () => {
    const adapter = new HangingAdapter("adapter://crm/rest-v1");
    const registry = new CapabilityRegistry();
    // 用最小合法超时让用例跑得快
    const raw = loadContract(join(EXAMPLES, "crm.customer.update_note.json")).raw;
    registry.register(
      new CapabilityContract({ ...raw, status: "published", timeout_ms: 100 }),
    );
    const { gateway, actor } = harnessWith(adapter, { registry });

    const first = await gateway
      .invoke(actor, CRM_ID, NOTE, { idempotencyKey: "timeout-1" })
      .catch((error: unknown) => error);
    expect(first).toBeInstanceOf(UpstreamUnavailable);

    const replay = await gateway
      .invoke(actor, CRM_ID, NOTE, { idempotencyKey: "timeout-1" })
      .catch((error: unknown) => error);

    expect(replay).toBeInstanceOf(UpstreamUnavailable);
    expect((replay as Error).message).toContain("结果未知");
    // 只执行过一次：重放没有重新调适配器
    expect(adapter.calls).toBe(1);
  });
});

describe("§8-5 明确的业务失败之后，可以用同一个键重试", () => {
  it("Forbidden 会释放占位，同一个键可以再试", async () => {
    const adapter = new RejectingAdapter("adapter://crm/rest-v1");
    const { gateway, actor } = harnessWith(adapter);

    const first = await gateway
      .invoke(actor, CRM_ID, NOTE, { idempotencyKey: "retry-1" })
      .catch((error: unknown) => error);
    expect(first).toBeInstanceOf(Forbidden);

    // 换个条件让适配器成功（模拟"业务失败被修正"）
    adapter.fail = false;
    const second = await gateway.invoke(actor, CRM_ID, NOTE, { idempotencyKey: "retry-1" });

    expect(second.status).toBe("succeeded");
    expect(adapter.calls).toBe(2);
  });
});

describe("§8-6 审计写不进去时请求被拒绝", () => {
  it("写操作：attempt 审计失败 → 不调适配器，且占位被释放", async () => {
    const adapter = new CountingAdapter("adapter://crm/rest-v1");
    const sink = new FailingAuditSink();
    const { gateway, actor } = harnessWith(adapter, { auditor: sink });

    const error = await gateway
      .invoke(actor, CRM_ID, NOTE, { idempotencyKey: "audit-fail-1" })
      .catch((caught: unknown) => caught);

    // 语义变更（§14 第 3 条）：审计失败统一用 AUDIT_UNAVAILABLE，
    // 并在 details 里告诉调用方"没有执行、可以用同一个键重试"。
    expect(error).toBeInstanceOf(AuditUnavailable);
    if (!(error instanceof AuditUnavailable)) {
      throw new Error("应当是 AuditUnavailable");
    }
    expect(error.message).toContain("审计写入失败");
    expect(error.details["executed"]).toBe(false);
    expect(error.details["retry_with_same_key"]).toBe(true);
    expect(adapter.calls).toBe(0);

    // 占位已释放：换一个能写审计的 sink 也不能"捡到"这条记录
    const record = await gateway.idempotencyStore.get({
      orgId: actor.orgId,
      actorId: actor.subjectId,
      capabilityId: CRM_ID,
      idempotencyKey: "audit-fail-1",
    });
    expect(record).toBeNull();
  });

  it("只读操作：outcome 审计失败 → 数据不返回", async () => {
    const adapter = new CountingAdapter("adapter://erp/rest-v2");
    const sink = new FailingAuditSink();
    const { gateway, actor } = harnessWith(adapter, { auditor: sink });

    const error = await gateway
      .invoke(actor, ERP_ID, NOV_RANGE)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AuditUnavailable);
    expect((error as Error).message).toContain("审计写入失败");
    // 只读操作没有占位，适配器是执行了的；但结果被扣住没有返回。
    // 只读没有"重试取回"的问题（不产生副作用），details 仍标 retry_with_same_key
    // 是为了让调用方的重试逻辑统一。
    expect(adapter.calls).toBe(1);
  });

  it("拒绝类事件审计失败时仍然拒绝（不会改判放行）", async () => {
    const adapter = new CountingAdapter("adapter://crm/rest-v1");
    const sink = new FailingAuditSink();
    const { gateway } = harnessWith(adapter, { auditor: sink });
    const intern = actorFor(makeIdp(), "U-1003");

    const error = await gateway
      .invoke(intern, CRM_ID, NOTE, { idempotencyKey: "deny-1" })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Forbidden);
    expect(adapter.calls).toBe(0);
  });
});

describe("§8-8 三类失败都会写审计", () => {
  it("入参校验失败写一条 deny 审计", async () => {
    const adapter = new CountingAdapter("adapter://erp/rest-v2");
    const { gateway, audit, actor } = harnessWith(adapter);

    await expect(
      gateway.invoke(actor, ERP_ID, { ...NOV_RANGE, page_size: "x" }),
    ).rejects.toBeInstanceOf(ValidationError);

    const last = memoryEvents(audit).at(-1);
    expect(last?.decision).toBe("deny");
    expect(last?.reasonCode).toBe("VALIDATION_ERROR");
    expect(adapter.calls).toBe(0);
  });

  it("缺少幂等键写一条 deny 审计", async () => {
    const adapter = new CountingAdapter("adapter://crm/rest-v1");
    const { gateway, audit, actor } = harnessWith(adapter);

    await expect(gateway.invoke(actor, CRM_ID, NOTE)).rejects.toBeInstanceOf(ValidationError);

    const last = memoryEvents(audit).at(-1);
    expect(last?.decision).toBe("deny");
    expect(last?.reasonCode).toBe("VALIDATION_ERROR");
    expect(adapter.calls).toBe(0);
  });

  it("适配器抛非 PorticoError：outcome 审计记 failed + INTERNAL，并把记录标成 uncertain", async () => {
    const adapter = new ExplodingAdapter("adapter://crm/rest-v1");
    const { gateway, audit, actor } = harnessWith(adapter);

    const error = await gateway
      .invoke(actor, CRM_ID, NOTE, { idempotencyKey: "internal-1" })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TypeError);

    const events = memoryEvents(audit);
    // attempt + outcome 两条
    expect(events.map((event) => event.phase)).toEqual(["attempt", "outcome"]);
    expect(events.at(-1)?.resultStatus).toBe("failed");
    expect(events.at(-1)?.reasonCode).toBe("INTERNAL");

    const record = await gateway.idempotencyStore.get({
      orgId: actor.orgId,
      actorId: actor.subjectId,
      capabilityId: CRM_ID,
      idempotencyKey: "internal-1",
    });
    expect(record?.state).toBe("uncertain");
  });
});

describe("§5 写操作的两条审计", () => {
  it("成功写入：attempt(pending) + outcome(succeeded)", async () => {
    const adapter = new CountingAdapter("adapter://crm/rest-v1");
    const { gateway, audit, actor } = harnessWith(adapter);

    const result = await gateway.invoke(actor, CRM_ID, NOTE, { idempotencyKey: "two-1" });

    const events = memoryEvents(audit).filter((event) => event.traceId === result.traceId);
    expect(events.map((event) => event.phase)).toEqual(["attempt", "outcome"]);
    expect(events[0]?.resultStatus).toBe("pending");
    expect(events[1]?.resultStatus).toBe("succeeded");
    expect(events[1]?.reasonCode).toBe("OK");
  });

  it("只读操作只有一条 outcome 审计", async () => {
    const adapter = new CountingAdapter("adapter://erp/rest-v2");
    const { gateway, audit, actor } = harnessWith(adapter);

    const result = await gateway.invoke(actor, ERP_ID, NOV_RANGE);

    const events = memoryEvents(audit).filter((event) => event.traceId === result.traceId);
    expect(events).toHaveLength(1);
    expect(events[0]?.phase).toBe("outcome");
  });

  it("重放写一条 reason=idempotent_replay 的审计，且不调适配器", async () => {
    const adapter = new CountingAdapter("adapter://crm/rest-v1");
    const { gateway, audit, actor } = harnessWith(adapter);

    await gateway.invoke(actor, CRM_ID, NOTE, { idempotencyKey: "replay-audit" });
    const replay = await gateway.invoke(actor, CRM_ID, NOTE, { idempotencyKey: "replay-audit" });

    const replayEvents = memoryEvents(audit).filter(
      (event) => event.traceId === replay.traceId && event.phase === "outcome",
    );
    expect(replayEvents).toHaveLength(1);
    expect(replayEvents[0]?.reasonCode).toBe("IDEMPOTENT_REPLAY");
    expect(adapter.calls).toBe(1);
  });
});

describe("§5 restricted 数据不缓存", () => {
  it("重放只返回 already_executed 与首次 trace，不回放数据", async () => {
    const adapter = new CountingAdapter("adapter://crm/rest-v1");
    const raw = loadContract(join(EXAMPLES, "crm.customer.update_note.json")).raw;
    const registry = new CapabilityRegistry();
    // restricted 要求 code_mode.result_visibility = sandbox_only，否则契约本身不合法
    registry.register(
      new CapabilityContract({
        ...raw,
        status: "published",
        data_classification: "restricted",
        code_mode: { exposed: true, max_calls_per_execution: 5, result_visibility: "sandbox_only" },
      }),
    );
    const { gateway, actor } = harnessWith(adapter, { registry });

    const first = await gateway.invoke(actor, CRM_ID, NOTE, { idempotencyKey: "restricted-1" });
    const replay = await gateway.invoke(actor, CRM_ID, NOTE, { idempotencyKey: "restricted-1" });

    expect(first.result["new_version"]).toBe(4);
    expect(replay.result).toEqual({ already_executed: true, trace_id: first.traceId });
    expect(adapter.calls).toBe(1);
  });
});

describe("D-20 大整数进不了幂等摘要", () => {
  it("expected_version 超过 2^53-1 时被 schema 拦下", async () => {
    const adapter = new CountingAdapter("adapter://crm/rest-v1");
    const { gateway, actor } = harnessWith(adapter);

    await expect(
      gateway.invoke(
        actor,
        CRM_ID,
        { ...NOTE, expected_version: 9_007_199_254_740_993 },
        { idempotencyKey: "big-int" },
      ),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(adapter.calls).toBe(0);
  });

  it("canonicalDigest 自己也会拒绝超出范围的整数", () => {
    // schema 是第一道；这里锁住第二道：即使绕过 schema，摘要也不会把两个不同的
    // 大整数算成同一个值
    expect(() => canonicalDigest({ n: Number.MAX_SAFE_INTEGER + 2 })).toThrow(ValidationError);
    expect(canonicalDigest({ n: Number.MAX_SAFE_INTEGER })).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("Auditor 兼容名仍然可用", () => {
  it("new Auditor() 就是 MemoryAuditSink", () => {
    const auditor = new Auditor();
    expect(auditor).toBeInstanceOf(MemoryAuditSink);
    expect(auditor.events).toEqual([]);
  });
});

describe("C-3 写操作收尾失败", () => {
  it("complete() 失败：尽力标 uncertain、写 outcome 审计、返回 UpstreamUnavailable（结果未知）", async () => {
    const adapter = new CountingAdapter("adapter://crm/rest-v1");
    const audit = new MemoryAuditSink();
    // 只让 complete 失败：其余方法照常
    const store = new MemoryIdempotencyStore();
    store.complete = (): Promise<boolean> => Promise.reject(new Error("写幂等记录失败"));

    const registry = defaultRegistry();
    const adapters = new AdapterRegistry();
    adapters.register(adapter);
    const gateway = new LocalGateway(registry, adapters, audit, store);
    const actor = actorFor(makeIdp(), "U-1001");

    const error = await gateway
      .invoke(actor, CRM_ID, NOTE, { idempotencyKey: "complete-fail-1" })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(UpstreamUnavailable);
    expect((error as Error).message).toContain("结果未知");

    // 适配器执行了一次（真的写了），但结果没有返回
    expect(adapter.calls).toBe(1);

    // 记录被尽力标成 uncertain：之后的重放不会重新执行
    const record = await store.get({
      orgId: actor.orgId,
      actorId: actor.subjectId,
      capabilityId: CRM_ID,
      idempotencyKey: "complete-fail-1",
    });
    expect(record?.state).toBe("uncertain");

    // 有 outcome 审计，reason 为 UPSTREAM_UNAVAILABLE
    const outcomes = memoryEvents(audit).filter((event) => event.phase === "outcome");
    expect(outcomes.at(-1)?.reasonCode).toBe("UPSTREAM_UNAVAILABLE");
    expect(outcomes.at(-1)?.resultStatus).toBe("failed");

    // 重放：不再执行
    const replay = await gateway
      .invoke(actor, CRM_ID, NOTE, { idempotencyKey: "complete-fail-1" })
      .catch((caught: unknown) => caught);
    expect(replay).toBeInstanceOf(UpstreamUnavailable);
    expect(adapter.calls).toBe(1);

  });

  it("记录已 succeeded 但 outcome 审计失败：返回 AUDIT_UNAVAILABLE，提示用同一个键重试", async () => {
    const adapter = new CountingAdapter("adapter://crm/rest-v1");
    // 只让"第二次以后的 record"失败：第一次是 attempt，第二次是 outcome
    const audit = new FlakyAuditSink({ failFromCall: 2 });
    const registry = defaultRegistry();
    const adapters = new AdapterRegistry();
    adapters.register(adapter);
    const gateway = new LocalGateway(registry, adapters, audit, new MemoryIdempotencyStore());
    const actor = actorFor(makeIdp(), "U-1001");

    const error = await gateway
      .invoke(actor, CRM_ID, NOTE, { idempotencyKey: "outcome-fail-1" })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AuditUnavailable);
    if (!(error instanceof AuditUnavailable)) {
      throw new Error("应当是 AuditUnavailable");
    }
    expect(error.code).toBe("AUDIT_UNAVAILABLE");
    // 关键：details 必须告诉调用方"已经执行过，用同一个键重试"
    expect(error.details["executed"]).toBe(true);
    expect(error.details["retry_with_same_key"]).toBe(true);

    // 适配器只执行了一次
    expect(adapter.calls).toBe(1);
  });

  it("outcome 审计失败后用同一个键重试：取回结果，适配器仍只调用 1 次", async () => {
    const adapter = new CountingAdapter("adapter://crm/rest-v1");
    const audit = new FlakyAuditSink({ failFromCall: 2 });
    const registry = defaultRegistry();
    const adapters = new AdapterRegistry();
    adapters.register(adapter);
    const gateway = new LocalGateway(registry, adapters, audit, new MemoryIdempotencyStore());
    const actor = actorFor(makeIdp(), "U-1001");

    await gateway
      .invoke(actor, CRM_ID, NOTE, { idempotencyKey: "outcome-retry-1" })
      .catch((caught: unknown) => caught);

    // 恢复审计，用同一个键重试
    audit.recover();
    const replay = await gateway.invoke(actor, CRM_ID, NOTE, { idempotencyKey: "outcome-retry-1" });

    expect(replay.status).toBe("succeeded");
    expect(replay.result["new_version"]).toBe(4);
    // 一次成功重放，绝不重新执行适配器
    expect(adapter.calls).toBe(1);
  });
});

describe("M-4 policy 层拒绝 + 审计失败", () => {
  it("越区访问被 policy 拒绝，即使审计写不进去也仍然抛 Forbidden，并记 audit.write_failed", async () => {
    // 走 policy 分支：U-1001 有 erp.order.read，但显式请求 north-china
    const adapter = new CountingAdapter("adapter://erp/rest-v2");
    const logs: string[] = [];
    const audit = new FailingAuditSink();
    const registry = defaultRegistry();
    const adapters = new AdapterRegistry();
    adapters.register(adapter);
    const gateway = new LocalGateway(registry, adapters, audit, new MemoryIdempotencyStore(), {
      logger: (line: string): void => {
        logs.push(line);
      },
    });
    const actor = actorFor(makeIdp(), "U-1001");

    const error = await gateway
      .invoke(actor, ERP_ID, { ...NOV_RANGE, region: "north-china" })
      .catch((caught: unknown) => caught);

    // 仍然是 Forbidden，而不是 INTERNAL 或审计库的原始错误
    expect(error).toBeInstanceOf(Forbidden);
    expect((error as Error).message).toContain("超出授权范围");
    expect(adapter.calls).toBe(0);

    // 日志里有一条 audit.write_failed
    const failed = logs
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((event) => event["event"] === "audit.write_failed");
    expect(failed.length).toBeGreaterThan(0);
    expect(failed[0]?.["trace"]).toBeDefined();
    // 日志里不含审计库的错误细节
    expect(logs.join("\n")).not.toContain("审计库不可用");
  });
});

describe("C-2 租约过期的 in_progress → UPSTREAM_UNAVAILABLE，不重新执行", () => {
  it("快照已过期：网关把它落成 uncertain 并拒绝，适配器只调 1 次", async () => {
    const adapter = new CountingAdapter("adapter://crm/rest-v1");
    // 直接把一个"租约已过期"的记录塞进 store，模拟执行者失联
    const store = new MemoryIdempotencyStore();
    const now = new Date(Date.now() - 3_600_000);
    await store.claim({
      scope: {
        orgId: "org-demo",
        actorId: "U-1001",
        capabilityId: CRM_ID,
        idempotencyKey: "lease-expired-1",
      },
      requestDigest: canonicalDigest(NOTE),
      traceId: "trc_lost",
      leaseMs: 60_000,
      ttlMs: 24 * 60 * 60 * 1000,
      now,
    });

    const registry = defaultRegistry();
    const adapters = new AdapterRegistry();
    adapters.register(adapter);
    const gateway = new LocalGateway(registry, adapters, new MemoryAuditSink(), store);
    const actor = actorFor(makeIdp(), "U-1001");

    const error = await gateway
      .invoke(actor, CRM_ID, NOTE, { idempotencyKey: "lease-expired-1" })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(UpstreamUnavailable);
    expect((error as Error).message).toContain("结果未知");
    // 关键：适配器一次都没被调用
    expect(adapter.calls).toBe(0);

    // 记录已落成 uncertain，再次重放也不会执行
    const record = await store.get({
      orgId: actor.orgId,
      actorId: actor.subjectId,
      capabilityId: CRM_ID,
      idempotencyKey: "lease-expired-1",
    });
    expect(record?.state).toBe("uncertain");

    await gateway
      .invoke(actor, CRM_ID, NOTE, { idempotencyKey: "lease-expired-1" })
      .catch((caught: unknown) => caught);
    expect(adapter.calls).toBe(0);
  });
});
