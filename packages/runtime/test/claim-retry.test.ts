/**
 * §16.4（S-2）：占位冲突后记录已被释放时要重新 claim。
 *
 * 竞态：A 的 INSERT 冲突 → B 在 A 读取之前 release 了 → A 读不到记录。
 * 这不是错误状态，只是"刚好错开了"；重新 claim 几乎一定能成功。
 * 原来这里直接抛 UpstreamUnavailable，文案还写着"幂等记录写入失败"，误导性很强。
 */
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { loadContract } from "@portico/contract";

import {
  AdapterRegistry,
  CLAIM_RETRY_LIMIT,
  CapabilityRegistry,
  ClaimRaceError,
  ExecutionContext,
  LocalGateway,
  MemoryAuditSink,
  MemoryIdempotencyStore,
  UpstreamUnavailable,
  type ClaimInput,
  type ClaimResult,
  type IdempotencyRecord,
  type IdempotencyScope,
  type IdempotencyStore,
} from "../src/index.ts";
import { EXAMPLES, actorFor, makeIdp } from "./fixtures.ts";

const CRM_ID = "crm.customer.update_note";
const NOTE = { customer_id: "C-1001", note: "跟进", expected_version: 3 };

class CountingAdapter {
  readonly ref = "adapter://crm/rest-v1";
  calls = 0;
  // eslint-disable-next-line @typescript-eslint/require-await -- 计数即可
  async execute(ctx: ExecutionContext): Promise<Record<string, unknown>> {
    if (ctx.params["customer_id"] === undefined) {
      throw new Error("上下文缺参数");
    }
    this.calls += 1;
    return { new_version: 4 };
  }
}

/**
 * 前 N 次 claim 返回"冲突但记录已被释放"，之后正常。
 *
 * 这正是 S-2 描述的竞态：冲突之后读不到记录，说明占位者刚好释放了。
 */
class RacyStore implements IdempotencyStore {
  readonly #inner = new MemoryIdempotencyStore();
  readonly #conflicts: number;
  claims = 0;

  constructor(conflicts: number) {
    this.#conflicts = conflicts;
  }

  async claim(input: ClaimInput): Promise<ClaimResult> {
    this.claims += 1;
    if (this.claims <= this.#conflicts) {
      throw new ClaimRaceError();
    }
    return this.#inner.claim(input);
  }

  complete(scope: IdempotencyScope, response: unknown, traceId: string): Promise<boolean> {
    return this.#inner.complete(scope, response, traceId);
  }

  release(scope: IdempotencyScope, traceId: string): Promise<boolean> {
    return this.#inner.release(scope, traceId);
  }

  markUncertain(scope: IdempotencyScope, traceId: string): Promise<boolean> {
    return this.#inner.markUncertain(scope, traceId);
  }

  get(scope: IdempotencyScope): Promise<IdempotencyRecord | null> {
    return this.#inner.get(scope);
  }
}

/** 每次 claim 都抛同一个错误。 */
class FailingStore implements IdempotencyStore {
  readonly #error: Error;
  claims = 0;

  constructor(error: Error) {
    this.#error = error;
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- 接口要求 Promise
  async claim(): Promise<ClaimResult> {
    this.claims += 1;
    throw this.#error;
  }
  // eslint-disable-next-line @typescript-eslint/require-await -- 接口要求 Promise
  async complete(): Promise<boolean> {
    return false;
  }
  // eslint-disable-next-line @typescript-eslint/require-await -- 接口要求 Promise
  async release(): Promise<boolean> {
    return false;
  }
  // eslint-disable-next-line @typescript-eslint/require-await -- 接口要求 Promise
  async markUncertain(): Promise<boolean> {
    return false;
  }
  // eslint-disable-next-line @typescript-eslint/require-await -- 接口要求 Promise
  async get(): Promise<IdempotencyRecord | null> {
    return null;
  }
}

function makeGateway(store: IdempotencyStore): {
  gateway: LocalGateway;
  adapter: CountingAdapter;
} {
  const adapter = new CountingAdapter();
  const adapters = new AdapterRegistry();
  adapters.register(adapter);
  const registry = new CapabilityRegistry();
  registry.registerAll([loadContract(join(EXAMPLES, "crm.customer.update_note.json"))], {
    publish: true,
  });
  return { gateway: new LocalGateway(registry, adapters, new MemoryAuditSink(), store), adapter };
}

describe("§16.4 S-2：占位冲突后记录已被释放", () => {
  it("第 1 次冲突、第 2 次成功：适配器只调用 1 次", async () => {
    const store = new RacyStore(1);
    const { gateway, adapter } = makeGateway(store);
    const actor = actorFor(makeIdp(), "U-1001");

    const result = await gateway.invoke(actor, CRM_ID, NOTE, { idempotencyKey: "racy-1" });

    expect(result.status).toBe("succeeded");
    expect(adapter.calls).toBe(1);
    expect(store.claims).toBe(2);
  });

  it("连续 3 次冲突、第 4 次成功：仍在额度内（首试 + 3 次重试）", async () => {
    const store = new RacyStore(CLAIM_RETRY_LIMIT);
    const { gateway, adapter } = makeGateway(store);
    const actor = actorFor(makeIdp(), "U-1001");

    const result = await gateway.invoke(actor, CRM_ID, NOTE, { idempotencyKey: "racy-2" });

    expect(result.status).toBe("succeeded");
    expect(store.claims).toBe(CLAIM_RETRY_LIMIT + 1);
    expect(adapter.calls).toBe(1);
  });

  it("连续 4 次冲突（超出额度）：拒绝执行", async () => {
    const store = new RacyStore(CLAIM_RETRY_LIMIT + 1);
    const { gateway, adapter } = makeGateway(store);
    const actor = actorFor(makeIdp(), "U-1001");

    const error = await gateway
      .invoke(actor, CRM_ID, NOTE, { idempotencyKey: "racy-2b" })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(UpstreamUnavailable);
    expect(store.claims).toBe(CLAIM_RETRY_LIMIT + 1);
    expect(adapter.calls).toBe(0);
  });

  it("额度用尽后不会无限重试：恰好尝试 CLAIM_RETRY_LIMIT + 1 次", async () => {
    // 与上一条同一个场景，这里显式对照常量，防止以后有人把上限改大却没测试
    const store = new RacyStore(99);
    const { gateway } = makeGateway(store);
    const actor = actorFor(makeIdp(), "U-1001");

    await gateway
      .invoke(actor, CRM_ID, NOTE, { idempotencyKey: "racy-3" })
      .catch(() => undefined);

    expect(store.claims).toBe(CLAIM_RETRY_LIMIT + 1);
  });

  it("S-2：claim 抛普通错误时不重试，直接 fail-closed", async () => {
    // §17 S-2：只对"冲突且记录不存在"的竞态重试。连接失败、语句超时等
    // 真故障重试只会放大问题。
    const store = new FailingStore(new Error("connection terminated unexpectedly"));
    const { gateway, adapter } = makeGateway(store);
    const actor = actorFor(makeIdp(), "U-1001");

    const error = await gateway
      .invoke(actor, CRM_ID, NOTE, { idempotencyKey: "plain-error" })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(UpstreamUnavailable);
    expect((error as UpstreamUnavailable).details["retryable"]).toBe(false);
    // 只尝试了一次
    expect(store.claims).toBe(1);
    expect(adapter.calls).toBe(0);
  });

  it("失败的文案不再说成「幂等记录写入失败」（那是误导）", async () => {
    const store = new RacyStore(99);
    const { gateway } = makeGateway(store);
    const actor = actorFor(makeIdp(), "U-1001");

    const error = await gateway
      .invoke(actor, CRM_ID, NOTE, { idempotencyKey: "racy-4" })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(UpstreamUnavailable);
    const message = (error as Error).message;
    expect(message).not.toContain("幂等记录写入失败");
    expect(message).toMatch(/占位|重试|冲突/);
  });
});
