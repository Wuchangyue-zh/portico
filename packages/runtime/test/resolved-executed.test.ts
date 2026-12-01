/**
 * §16.3：`resolved_executed` 在网关侧的行为。
 *
 * 人工核对确认"上游已执行"之后，那个键就是终态：再重放必须返回
 * `ALREADY_EXECUTED`，**绝不能**再调适配器。details 里的
 * `{ executed: true, cached_result: false }` 明确告诉调用方"别再试了"。
 */
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { AlreadyExecuted } from "@portico/contract";
import { loadContract } from "@portico/contract";

import {
  AdapterRegistry,
  CapabilityRegistry,
  ExecutionContext,
  LocalGateway,
  MemoryAuditSink,
  MemoryIdempotencyStore,
  canonicalDigest,
  memoryEvents,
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

/** 直接返回一条 resolved_executed 记录的存储。 */
class ResolvedStore implements IdempotencyStore {
  writes: string[] = [];

  #record(scope: IdempotencyScope): IdempotencyRecord {
    const now = new Date();
    return {
      scope,
      requestDigest: canonicalDigest(NOTE),
      state: "resolved_executed",
      response: null,
      traceId: "trc_manual",
      createdAt: now,
      lockedUntil: now,
      expiresAt: new Date(now.getTime() + 86_400_000),
    };
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- 接口要求 Promise
  async claim(input: ClaimInput): Promise<ClaimResult> {
    return { kind: "existing", record: this.#record(input.scope) };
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
  audit: MemoryAuditSink;
} {
  const adapter = new CountingAdapter();
  const adapters = new AdapterRegistry();
  adapters.register(adapter);
  const registry = new CapabilityRegistry();
  registry.registerAll([loadContract(join(EXAMPLES, "crm.customer.update_note.json"))], {
    publish: true,
  });
  const audit = new MemoryAuditSink();
  return { gateway: new LocalGateway(registry, adapters, audit, store), adapter, audit };
}

describe("resolved_executed 的重放", () => {
  it("返回 ALREADY_EXECUTED，details 为 { executed:true, cached_result:false }", async () => {
    const store = new ResolvedStore();
    const { gateway } = makeGateway(store);
    const actor = actorFor(makeIdp(), "U-1001");

    const error = await gateway
      .invoke(actor, CRM_ID, NOTE, { idempotencyKey: "resolved-1" })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AlreadyExecuted);
    if (!(error instanceof AlreadyExecuted)) {
      throw new Error("应当是 AlreadyExecuted");
    }
    expect(error.code).toBe("ALREADY_EXECUTED");
    expect(error.details["executed"]).toBe(true);
    expect(error.details["cached_result"]).toBe(false);
  });

  it("绝不调用适配器，也不改写记录", async () => {
    const store = new ResolvedStore();
    const { gateway, adapter } = makeGateway(store);
    const actor = actorFor(makeIdp(), "U-1001");

    await gateway
      .invoke(actor, CRM_ID, NOTE, { idempotencyKey: "resolved-2" })
      .catch(() => undefined);

    expect(adapter.calls).toBe(0);
    expect(store.writes).toEqual([]);
  });

  it("留一条 IDEMPOTENT_REPLAY 审计（说明这次被当成重放处理）", async () => {
    const store = new ResolvedStore();
    const { gateway, audit } = makeGateway(store);
    const actor = actorFor(makeIdp(), "U-1001");

    await gateway
      .invoke(actor, CRM_ID, NOTE, { idempotencyKey: "resolved-3" })
      .catch(() => undefined);

    const events = memoryEvents(audit);
    expect(events).toHaveLength(1);
    expect(events[0]?.reasonCode).toBe("IDEMPOTENT_REPLAY");
  });

  it("与 succeeded 区分：succeeded 仍然回放缓存结果", async () => {
    // 防止把 succeeded 也改成抛 ALREADY_EXECUTED
    const adapter = new CountingAdapter();
    const adapters = new AdapterRegistry();
    adapters.register(adapter);
    const registry = new CapabilityRegistry();
    registry.registerAll([loadContract(join(EXAMPLES, "crm.customer.update_note.json"))], {
      publish: true,
    });
    const gateway = new LocalGateway(registry, adapters, new MemoryAuditSink(), new MemoryIdempotencyStore());
    const actor = actorFor(makeIdp(), "U-1001");

    await gateway.invoke(actor, CRM_ID, NOTE, { idempotencyKey: "succeeded-1" });
    const replay = await gateway.invoke(actor, CRM_ID, NOTE, { idempotencyKey: "succeeded-1" });

    expect(replay.status).toBe("succeeded");
    expect(replay.result["new_version"]).toBe(4);
    expect(adapter.calls).toBe(1);
  });
});
