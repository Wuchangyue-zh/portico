/**
 * 16.3 前置核查：遇到**未知**的幂等 state 时必须 fail-closed。
 *
 * 为什么重要：`0003` 会把 `resolved_executed` 加进 state 的 CHECK 约束，而
 * "先迁移、再升级代码"意味着库里一定会先出现旧代码不认识的状态。旧代码必须
 * 把它当成"不能执行"，而不是"可以执行"。
 *
 * 修复前的实测行为（本用例的红阶段）：`toRecord` 把未知状态一律映射成
 * `in_progress`，于是
 *   - 租约还在 → 返回 `IdempotencyConflict{retryable:true}`，**鼓励调用方重试**；
 *   - 租约过期 → 尝试 markUncertain（0 行不生效）→ 重读 → 又映射成
 *     `in_progress` → **无限递归**。
 * 两种都不是 fail-closed。正确行为：直接 `UpstreamUnavailable`，不调适配器、
 * 不改写记录。
 */
import { describe, expect, it } from "vitest";

import {
  AdapterRegistry,
  CapabilityRegistry,
  LocalGateway,
  MemoryAuditSink,
  UpstreamUnavailable,
  canonicalDigest,
  isKnownIdempotencyState,
  parseIdempotencyState,
  type ClaimInput,
  type ClaimResult,
  type IdempotencyRecord,
  type IdempotencyScope,
  type IdempotencyStore,
} from "../src/index.ts";
import { join } from "node:path";

import { loadContract } from "@portico/contract";

import { EXAMPLES, actorFor, makeIdp } from "./fixtures.ts";
import type { ExecutionContext } from "../src/index.ts";

const CRM_ID = "crm.customer.update_note";
const NOTE = { customer_id: "C-1001", note: "跟进", expected_version: 3 };

/** 计数适配器：只要被调用就说明"未知状态被当成可执行"了。 */
class CountingAdapter {
  readonly ref = "adapter://crm/rest-v1";
  calls = 0;

  // eslint-disable-next-line @typescript-eslint/require-await -- 计数即可
  async execute(ctx: ExecutionContext): Promise<Record<string, unknown>> {
    // 用一下参数，避免 no-unused-vars；顺便确认拿到的确实是我们发下去的参数
    if (ctx.params["customer_id"] === undefined) {
      throw new Error("上下文缺参数");
    }
    this.calls += 1;
    return { new_version: 4 };
  }
}

/**
 * 返回"未知 state"的幂等存储。
 *
 * 真实来源是数据库里的新状态（例如 `resolved_executed`）被旧代码读到；
 * 这里直接构造同样的形状，不依赖数据库。
 */
class UnknownStateStore implements IdempotencyStore {
  readonly #state: string;
  readonly #leaseExpired: boolean;
  readonly writes: string[] = [];

  constructor(options: { state: string; leaseExpired: boolean }) {
    this.#state = options.state;
    this.#leaseExpired = options.leaseExpired;
  }

  #record(scope: IdempotencyScope, input?: ClaimInput): IdempotencyRecord {
    const now = new Date();
    return {
      scope,
      requestDigest: canonicalDigest(NOTE),
      // 故意越过类型：模拟"库里有、但代码不认识"的状态
      state: this.#state as IdempotencyRecord["state"],
      response: null,
      traceId: "trc_unknown",
      createdAt: now,
      lockedUntil: new Date(now.getTime() + (this.#leaseExpired ? -3_600_000 : 3_600_000)),
      expiresAt: new Date(now.getTime() + 86_400_000),
      ...(input === undefined ? {} : { traceId: input.traceId }),
    };
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- 接口要求 Promise
  async claim(input: ClaimInput): Promise<ClaimResult> {
    return { kind: "existing", record: this.#record(input.scope, input) };
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- 接口要求 Promise
  async complete(): Promise<boolean> {
    this.writes.push("complete");
    return false;
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- 接口要求 Promise
  async release(): Promise<boolean> {
    this.writes.push("release");
    return false;
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- 接口要求 Promise
  async markUncertain(): Promise<boolean> {
    this.writes.push("markUncertain");
    return false;
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- 接口要求 Promise
  async get(scope: IdempotencyScope): Promise<IdempotencyRecord | null> {
    return this.#record(scope);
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

  return {
    gateway: new LocalGateway(registry, adapters, new MemoryAuditSink(), store),
    adapter,
  };
}

describe("16.3 前置核查：未知 state 必须 fail-closed", () => {
  for (const leaseExpired of [false, true]) {
    const label = leaseExpired ? "租约已过期" : "租约仍在";

    it(`${label} + 未知 state：返回 UpstreamUnavailable，不调适配器`, async () => {
      const store = new UnknownStateStore({ state: "future_state_from_v4", leaseExpired });
      const { gateway, adapter } = makeGateway(store);
      const actor = actorFor(makeIdp(), "U-1001");

      const error = await gateway
        .invoke(actor, CRM_ID, NOTE, { idempotencyKey: "unknown-state-1" })
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(UpstreamUnavailable);
      expect((error as Error).message).toContain("无法识别");
      // 绝不能当成"可以执行"
      expect(adapter.calls).toBe(0);
      // 也不该反过来改写记录（resolved_executed 是人工核对的结果）
      expect(store.writes).toEqual([]);
    });
  }

  it("未知 state 的错误里不能带 retryable（否则会诱导调用方重试）", async () => {
    const store = new UnknownStateStore({ state: "future_state_from_v4", leaseExpired: true });
    const { gateway } = makeGateway(store);
    const actor = actorFor(makeIdp(), "U-1001");

    const error = await gateway
      .invoke(actor, CRM_ID, NOTE, { idempotencyKey: "unknown-state-2" })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(UpstreamUnavailable);
    expect((error as UpstreamUnavailable).details["retryable"]).not.toBe(true);
  });

  it("任何不认识的字符串都走同一条 fail-closed 分支", async () => {
    for (const state of ["future_state_from_v4", "something_new", "", "SUCCEEDED"]) {
      const store = new UnknownStateStore({ state, leaseExpired: false });
      const { gateway, adapter } = makeGateway(store);
      const actor = actorFor(makeIdp(), "U-1001");

      const error = await gateway
        .invoke(actor, CRM_ID, NOTE, { idempotencyKey: `unknown-${state}` })
        .catch((caught: unknown) => caught);

      expect(error, state).toBeInstanceOf(UpstreamUnavailable);
      expect(adapter.calls, state).toBe(0);
    }
  });

  it("已知状态不受影响：succeeded 仍然重放", async () => {
    // 防止修复把正常分支一并改坏
    const adapter = new CountingAdapter();
    const adapters = new AdapterRegistry();
    adapters.register(adapter);
    const registry = new CapabilityRegistry();
    registry.registerAll([loadContract(join(EXAMPLES, "crm.customer.update_note.json"))], {
      publish: true,
    });

    const store = new (class implements IdempotencyStore {
      readonly #inner = new MemoryIdempotencyStoreForTest();
      // eslint-disable-next-line @typescript-eslint/require-await -- 委托
      async claim(input: ClaimInput): Promise<ClaimResult> {
        const first = await this.#inner.claim({ ...input, scope: input.scope });
        return first;
      }
      // eslint-disable-next-line @typescript-eslint/require-await -- 委托
      async complete(scope: IdempotencyScope, response: unknown, traceId: string): Promise<boolean> {
        return this.#inner.complete(scope, response, traceId);
      }
      // eslint-disable-next-line @typescript-eslint/require-await -- 委托
      async release(scope: IdempotencyScope, traceId: string): Promise<boolean> {
        return this.#inner.release(scope, traceId);
      }
      // eslint-disable-next-line @typescript-eslint/require-await -- 委托
      async markUncertain(scope: IdempotencyScope, traceId: string): Promise<boolean> {
        return this.#inner.markUncertain(scope, traceId);
      }
      // eslint-disable-next-line @typescript-eslint/require-await -- 委托
      async get(scope: IdempotencyScope): Promise<IdempotencyRecord | null> {
        return this.#inner.get(scope);
      }
    })();

    const gateway = new LocalGateway(registry, adapters, new MemoryAuditSink(), store);
    const actor = actorFor(makeIdp(), "U-1001");

    await gateway.invoke(actor, CRM_ID, NOTE, { idempotencyKey: "known-1" });
    const replay = await gateway.invoke(actor, CRM_ID, NOTE, { idempotencyKey: "known-1" });

    expect(replay.status).toBe("succeeded");
    expect(adapter.calls).toBe(1);
  });
});

/** 延迟取用，避免顶层再 import 一次 */
class MemoryIdempotencyStoreForTest {
  readonly #records = new Map<string, IdempotencyRecord>();

  #key(scope: IdempotencyScope): string {
    return [scope.orgId, scope.actorId, scope.capabilityId, scope.idempotencyKey].join("\u0000");
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- 接口要求 Promise
  async claim(input: ClaimInput): Promise<ClaimResult> {
    const key = this.#key(input.scope);
    const existing = this.#records.get(key);
    if (existing !== undefined) {
      return { kind: "existing", record: existing };
    }
    const now = new Date();
    const record: IdempotencyRecord = {
      scope: input.scope,
      requestDigest: input.requestDigest,
      state: "in_progress",
      response: null,
      traceId: input.traceId,
      createdAt: now,
      lockedUntil: new Date(now.getTime() + input.leaseMs),
      expiresAt: new Date(now.getTime() + input.ttlMs),
    };
    this.#records.set(key, record);
    return { kind: "claimed", record };
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- 接口要求 Promise
  async complete(scope: IdempotencyScope, response: unknown, traceId: string): Promise<boolean> {
    const key = this.#key(scope);
    const existing = this.#records.get(key);
    if (existing?.state !== "in_progress" || existing.traceId !== traceId) {
      return false;
    }
    this.#records.set(key, { ...existing, state: "succeeded", response });
    return true;
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- 接口要求 Promise
  async release(scope: IdempotencyScope, traceId: string): Promise<boolean> {
    const key = this.#key(scope);
    const existing = this.#records.get(key);
    if (existing?.state !== "in_progress" || existing.traceId !== traceId) {
      return false;
    }
    this.#records.delete(key);
    return true;
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- 接口要求 Promise
  async markUncertain(scope: IdempotencyScope, traceId: string): Promise<boolean> {
    const key = this.#key(scope);
    const existing = this.#records.get(key);
    if (existing?.state !== "in_progress" || existing.traceId !== traceId) {
      return false;
    }
    this.#records.set(key, { ...existing, state: "uncertain", response: null });
    return true;
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- 接口要求 Promise
  async get(scope: IdempotencyScope): Promise<IdempotencyRecord | null> {
    return this.#records.get(this.#key(scope)) ?? null;
  }
}

describe("parseIdempotencyState：收窄层本身", () => {
  it("认识的三个状态原样返回", () => {
    // resolved_executed 自 0003 起也是已知状态（它有自己的分支）
    for (const state of ["in_progress", "succeeded", "uncertain", "resolved_executed"]) {
      expect(parseIdempotencyState(state)).toBe(state);
      expect(isKnownIdempotencyState(state)).toBe(true);
    }
  });

  it("不认识的字符串收窄成哨兵 unknown（不退回 in_progress）", () => {
    for (const raw of ["future_state_from_v4", "", "SUCCEEDED", "unknown", "In_Progress"]) {
      expect(parseIdempotencyState(raw), raw).toBe("unknown");
      expect(isKnownIdempotencyState(raw), raw).toBe(false);
    }
  });

  it("哨兵 unknown 本身不算已知状态", () => {
    expect(isKnownIdempotencyState("unknown")).toBe(false);
  });
});
