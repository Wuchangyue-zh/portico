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
  it("先鉴权再校验入参：有权限但越权时拿到的是 Forbidden，不是 schema 报错", async () => {
    // C3-3：原来的用例用的是实习生（连能力都发现不了），Forbidden 来自"发现即鉴权"，
    // 根本没走到 policy，所以这条测试是空转的。这里换成 U-1001：
    //   - region: "north-china" → policy 判定为显式越权
    //   - page_size: "x"        → schema 校验一定失败
    // 期望 Forbidden 而不是 ValidationError。把顺序调反，这条测试就会失败。
    const directory = makeDirectory();
    const idp = makeIdp(directory);
    const south = actorFor(idp, "U-1001");

    const registry = new CapabilityRegistry();
    registry.registerAll(
      [
        loadContract(join(EXAMPLES, "erp.order.search.json")),
        loadContract(join(EXAMPLES, "crm.customer.update_note.json")),
      ],
      { publish: true },
    );
    const gateway = new LocalGateway(registry, new AdapterRegistry(), new Auditor());

    const error = await gateway
      .invoke(south, "erp.order.search", {
        ...NOV_RANGE,
        region: "north-china",
        page_size: "x",
      })
      .catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(Forbidden);
    // 证据要落在"是 policy 拒的"：审计 reason 必须是越权说明，而不是 schema 报错
    const last = gateway.auditor.events.at(-1);
    expect(last?.reason).toContain("超出授权范围");
    expect(last?.resultStatus).toBe("rejected");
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

describe("D-11 强制 async 与耗时复核", () => {
  /** 同步忙等：会阻塞事件循环，网关的计时器根本来不及触发。 */
  class BusyWaitAdapter implements Adapter {
    readonly ref = ERP_REF;

    // eslint-disable-next-line @typescript-eslint/require-await -- 这条用例要的正是"没有 await 的同步忙等"
    async execute(): Promise<Record<string, unknown>> {
      const deadline = performance.now() + 150;
      let sink = 0;
      while (performance.now() < deadline) {
        sink += 1;
      }
      // 让 sink 被读到，避免被优化掉，同时满足未使用变量的检查
      if (sink < 0) {
        throw new Error("不可达");
      }
      return { rows: [] };
    }
  }

  it("D-11 适配器同步忙等超过 timeout 时，调用方仍拿到 UpstreamUnavailable", async () => {
    // 旧实现在这种情况下会把结果标成 succeeded：计时器被事件循环阻塞，没能触发。
    // 现在网关在 await 之后再复核一次耗时。
    const directory = makeDirectory();
    const idp = makeIdp(directory);
    const actor = actorFor(idp, "U-1001");

    const registry = new CapabilityRegistry();
    registry.register(erpContractWithTimeout(100));
    const adapters = new AdapterRegistry();
    adapters.register(new BusyWaitAdapter());
    const gateway = new LocalGateway(registry, adapters, new Auditor());

    await expect(gateway.invoke(actor, "erp.order.search", NOV_RANGE)).rejects.toBeInstanceOf(
      UpstreamUnavailable,
    );

    const last = gateway.auditor.events.at(-1);
    expect(last?.resultStatus).toBe("failed");
    expect(last?.reason).toBe("UPSTREAM_UNAVAILABLE");
  });

  /** 超时之后才失败的适配器：迟到的 rejection 不能变成未处理拒绝。 */
  class LateRejectAdapter implements Adapter {
    readonly ref = ERP_REF;

    async execute(): Promise<Record<string, unknown>> {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 300);
      });
      throw new Error("适配器在超时之后才失败");
    }
  }

  it("D-11 超时之后才 reject 不产生 unhandledRejection", async () => {
    const rejections: unknown[] = [];
    const listener = (reason: unknown): void => {
      rejections.push(reason);
    };
    process.on("unhandledRejection", listener);

    try {
      const directory = makeDirectory();
      const idp = makeIdp(directory);
      const actor = actorFor(idp, "U-1001");

      const registry = new CapabilityRegistry();
      registry.register(erpContractWithTimeout(100));
      const adapters = new AdapterRegistry();
      adapters.register(new LateRejectAdapter());
      const gateway = new LocalGateway(registry, adapters, new Auditor());

      await expect(gateway.invoke(actor, "erp.order.search", NOV_RANGE)).rejects.toBeInstanceOf(
        UpstreamUnavailable,
      );

      // 等到迟到的 rejection 真的发生
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 400);
      });
    } finally {
      process.off("unhandledRejection", listener);
    }

    expect(rejections).toEqual([]);
  });

  it("D-11 适配器超时后才失败时，报的是超时而不是它的原始错误", async () => {
    // 失败分支同样复核耗时：适配器往往正是因为超时才抛错（连接被掐、上游 504）。
    // 把它的原始错误报上去，调用方会当成业务失败去重试，而实际原因是被网关判了超时。
    const directory = makeDirectory();
    const idp = makeIdp(directory);
    const actor = actorFor(idp, "U-1001");

    const registry = new CapabilityRegistry();
    registry.register(erpContractWithTimeout(100));
    const adapters = new AdapterRegistry();
    adapters.register(new LateRejectAdapter());
    const gateway = new LocalGateway(registry, adapters, new Auditor());

    const error = await gateway
      .invoke(actor, "erp.order.search", NOV_RANGE)
      .catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(UpstreamUnavailable);
    expect((error as Error).message).not.toContain("超时之后才失败");
    expect((error as Error).message).toContain("上限");
  });

  it("D-11 类型层：同步返回值的适配器无法通过类型检查", () => {
    // 运行时的检查已经有了；这里锁住**编译期**的约束，防止有人把 Adapter 的
    // 返回类型改回 `T | Promise<T>`——那样同步驱动又会被允许，D-11 就白改了。
    // 类型检查在编译期完成，运行期只需要这个对象能构造出来。
    const syncAdapter: Adapter = {
      ref: "adapter://sync",
      // @ts-expect-error 同步返回值不符合 Adapter.execute，必须返回 Promise
      execute: () => ({ rows: [] }),
    };

    expect(syncAdapter.ref).toBe("adapter://sync");
  });
});
