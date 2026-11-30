/**
 * 网关：顺序、超时与审计。
 *
 * D-02 偏差测试：Python 的线程池超时只能"不再等"，线程仍在后台跑；
 * TS 版在超时的同时 abort，适配器能收到信号并尽快收手。
 */
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { CapabilityContract, loadContract } from "@portico/contract";

import {
  AdapterRegistry,
  Auditor,
  ExecutionContext,
  Forbidden,
  LocalGateway,
  UpstreamUnavailable,
} from "../src/index.ts";
import type { Adapter } from "../src/index.ts";
import { CapabilityRegistry } from "../src/index.ts";
import { EXAMPLES, NOV_RANGE, actorFor, makeDirectory, makeIdp } from "./fixtures.ts";

const ERP_REF = "adapter://erp/rest-v2";

/** 超时上限拉到最小合法值（schema 要求 >= 100），让测试跑得快。 */
function erpContractWithTimeout(timeoutMs: number): CapabilityContract {
  const raw = loadContract(join(EXAMPLES, "erp.order.search.json")).raw;
  return new CapabilityContract({ ...raw, status: "published", timeout_ms: timeoutMs });
}

class RecordingSlowAdapter implements Adapter {
  readonly ref = ERP_REF;
  calls = 0;
  aborted = false;
  abortReason: unknown = null;

  async execute(ctx: ExecutionContext): Promise<Record<string, unknown>> {
    this.calls += 1;
    await new Promise<void>((resolve) => {
      ctx.signal.addEventListener(
        "abort",
        () => {
          this.aborted = ctx.signal.aborted;
          this.abortReason = ctx.signal.reason;
          resolve();
        },
        { once: true },
      );
      // 兜底，避免实现出错时测试永远挂着；unref 让它不阻止进程退出
      setTimeout(resolve, 2000).unref();
    });
    return { rows: [] };
  }
}

describe("gateway 的调用顺序", () => {
  it("先鉴权再校验入参：无权限时不泄露 schema 细节", () => {
    // 反过来做（先 validateInput）会让没有权限的调用方拿到字段级报错，
    // 等于把能力契约的结构泄露给不该看见它的人。
    const directory = makeDirectory();
    const idp = makeIdp(directory);
    const intern = actorFor(idp, "U-1003");

    const registry = new CapabilityRegistry();
    registry.registerAll(
      [loadContract(join(EXAMPLES, "erp.order.search.json")), loadContract(join(EXAMPLES, "crm.customer.update_note.json"))],
      { publish: true },
    );
    const gateway = new LocalGateway(registry, new AdapterRegistry(), new Auditor());

    // 入参也不合法，但期望的失败原因是权限，不是 schema
    return expect(
      gateway.invoke(intern, "crm.customer.update_note", { customer_id: 42 }),
    ).rejects.toBeInstanceOf(Forbidden);
  });

  it("适配器缺失：转成 UPSTREAM_UNAVAILABLE 并留痕", () => {
    const directory = makeDirectory();
    const idp = makeIdp(directory);
    const actor = actorFor(idp, "U-1001");

    const registry = new CapabilityRegistry();
    registry.registerAll([loadContract(join(EXAMPLES, "erp.order.search.json"))], {
      publish: true,
    });
    const gateway = new LocalGateway(registry, new AdapterRegistry(), new Auditor());

    return expect(gateway.invoke(actor, "erp.order.search", NOV_RANGE))
      .rejects.toBeInstanceOf(UpstreamUnavailable)
      .then(() => {
        const last = gateway.auditor.events.at(-1);
        expect(last?.decision).toBe("deny");
        expect(last?.resultStatus).toBe("error");
        expect(last?.reason).toContain("未找到适配器");
      });
  });
});

describe("D-02 超时中止", () => {
  it("D-02 超时后适配器能收到 abort", async () => {
    const directory = makeDirectory();
    const idp = makeIdp(directory);
    const actor = actorFor(idp, "U-1001");
    const adapter = new RecordingSlowAdapter();

    const registry = new CapabilityRegistry();
    registry.register(erpContractWithTimeout(100));
    const adapters = new AdapterRegistry();
    adapters.register(adapter);
    const gateway = new LocalGateway(registry, adapters, new Auditor());

    await expect(gateway.invoke(actor, "erp.order.search", NOV_RANGE)).rejects.toBeInstanceOf(
      UpstreamUnavailable,
    );

    expect(adapter.calls).toBe(1);
    expect(adapter.aborted).toBe(true);
    // 中止原因就是抛给调用方的那个错误，方便适配器区分"超时"与"被取消"
    expect(adapter.abortReason).toBeInstanceOf(UpstreamUnavailable);
  });

  it("D-02 超时按失败记审计（reason 为错误码）", async () => {
    const directory = makeDirectory();
    const idp = makeIdp(directory);
    const actor = actorFor(idp, "U-1001");
    const adapter = new RecordingSlowAdapter();

    const registry = new CapabilityRegistry();
    registry.register(erpContractWithTimeout(100));
    const adapters = new AdapterRegistry();
    adapters.register(adapter);
    const gateway = new LocalGateway(registry, adapters, new Auditor());

    await expect(gateway.invoke(actor, "erp.order.search", NOV_RANGE)).rejects.toBeInstanceOf(
      UpstreamUnavailable,
    );

    const last = gateway.auditor.events.at(-1);
    expect(last?.decision).toBe("allow");
    expect(last?.resultStatus).toBe("failed");
    expect(last?.reason).toBe("UPSTREAM_UNAVAILABLE");
    expect(last?.traceId).toMatch(/^trc_[0-9a-f]{16}$/);
  });
});
