/**
 * 网关：顺序、超时与审计。
 *
 * D-02 偏差测试：Python 的线程池超时只能"不再等"，线程仍在后台跑；
 * TS 版在超时的同时 abort，适配器能收到信号并尽快收手。
 */
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { CapabilityContract, loadContract } from "@portico/contract";

import {
  AdapterRegistry,
  Auditor,
  memoryEvents,
  ExecutionContext,
  Forbidden,
  LocalGateway,
  UpstreamUnavailable,
  ValidationError,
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
    const last = memoryEvents(gateway.auditor).at(-1);
    // §16.2：reason 拆成 code + detail；policy 的解释进 detail
    expect(last?.reasonCode).toBe("FORBIDDEN");
    expect(last?.reasonDetail).toContain("超出授权范围");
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
        const last = memoryEvents(gateway.auditor).at(-1);
        expect(last?.decision).toBe("deny");
        // 翻转自 "error"：设计 §4 的 audit_events.result_status 只有
        // pending/succeeded/failed/rejected 四个取值，"error" 不在其中。
        expect(last?.resultStatus).toBe("failed");
        // 翻转自 "未找到适配器"（错误文案）：审计的 reason 现在统一记错误码，
        // 文案会随实现变化，错误码才是可查询、可聚合的字段。
        expect(last?.reasonCode).toBe("UPSTREAM_UNAVAILABLE");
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

    const last = memoryEvents(gateway.auditor).at(-1);
    expect(last?.decision).toBe("allow");
    expect(last?.resultStatus).toBe("failed");
    expect(last?.reasonCode).toBe("UPSTREAM_UNAVAILABLE");
    expect(last?.traceId).toMatch(/^trc_[0-9a-f]{16}$/);
  });
});

describe("超时与守规矩的适配器", () => {
  /** 收到 abort 就立刻以普通 Error 结束：这是适配器"该做的事"。 */
  class AbortingAdapter implements Adapter {
    readonly ref = ERP_REF;
    calls = 0;

    execute(ctx: ExecutionContext): Promise<Record<string, unknown>> {
      this.calls += 1;
      return new Promise((_resolve, reject) => {
        ctx.signal.addEventListener(
          "abort",
          () => {
            reject(new Error("适配器响应 abort 而中止"));
          },
          { once: true },
        );
      });
    }
  }

  it("计时器比 performance.now() 量出的耗时早触发时，仍然报超时而不是适配器的原始错误", async () => {
    // CI（Node 26）上实际出现过：计时器触发时 performance.now() 量出的耗时恰好 ≤ 上限，
    // 而适配器因 abort 抛出的普通 Error 先被 Promise.race 看到，于是超时被报成 INTERNAL。
    // 这里把 performance.now() 冻住，让"耗时复核"永远认为没超时，确定性地复现那个时序。
    const directory = makeDirectory();
    const idp = makeIdp(directory);
    const actor = actorFor(idp, "U-1001");
    const adapter = new AbortingAdapter();

    const registry = new CapabilityRegistry();
    registry.register(erpContractWithTimeout(100));
    const adapters = new AdapterRegistry();
    adapters.register(adapter);
    const gateway = new LocalGateway(registry, adapters, new Auditor());

    const frozen = performance.now();
    const spy = vi.spyOn(performance, "now").mockReturnValue(frozen);
    let error: unknown;
    try {
      error = await gateway.invoke(actor, "erp.order.search", NOV_RANGE).catch((cause: unknown) => cause);
    } finally {
      spy.mockRestore();
    }

    expect(adapter.calls).toBe(1);
    expect(error).toBeInstanceOf(UpstreamUnavailable);
    expect((error as Error).message).toContain("上限");
    expect((error as Error).message).not.toContain("响应 abort");
    const last = memoryEvents(gateway.auditor).at(-1);
    expect(last?.reasonCode).toBe("UPSTREAM_UNAVAILABLE");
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

    const last = memoryEvents(gateway.auditor).at(-1);
    expect(last?.resultStatus).toBe("failed");
    expect(last?.reasonCode).toBe("UPSTREAM_UNAVAILABLE");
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

  /**
   * 同步忙等超过上限后抛错。
   *
   * 事件循环被占满，网关的 setTimeout 根本没机会触发；execute 返回的 rejected
   * promise 先被 race 观察到，catch 里才会走到"失败分支也复核耗时"那段。
   */
  class BusyWaitThenThrowAdapter implements Adapter {
    readonly ref = ERP_REF;

    // eslint-disable-next-line @typescript-eslint/require-await -- 这条用例要的正是"没有 await 的同步忙等"
    async execute(): Promise<Record<string, unknown>> {
      const deadline = performance.now() + 150;
      let sink = 0;
      while (performance.now() < deadline) {
        sink += 1;
      }
      if (sink < 0) {
        throw new Error("不可达");
      }
      throw new Error("忙等之后失败");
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
    //
    // 关键：适配器必须**同步忙等**后抛错。用 setTimeout(300) 的话，100ms 的计时器
    // 先触发、race 先以 UpstreamUnavailable 落定，catch 里看到的已经是超时错误，
    // 复核分支根本不执行——测试会空转（第 5 轮评审 §2 b）。
    const directory = makeDirectory();
    const idp = makeIdp(directory);
    const actor = actorFor(idp, "U-1001");

    const registry = new CapabilityRegistry();
    registry.register(erpContractWithTimeout(100));
    const adapters = new AdapterRegistry();
    adapters.register(new BusyWaitThenThrowAdapter());
    const gateway = new LocalGateway(registry, adapters, new Auditor());

    const error = await gateway
      .invoke(actor, "erp.order.search", NOV_RANGE)
      .catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(UpstreamUnavailable);
    // 必须是被改写成超时，而不是保留适配器自己的文案
    expect((error as Error).message).not.toContain("忙等之后失败");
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

describe("D-34 网关强制幂等键格式", () => {
  /** 记录调用次数的适配器：用来证明非法幂等键根本到不了执行端。 */
  class CountingAdapter implements Adapter {
    readonly ref = "adapter://crm/rest-v1";
    calls = 0;

    // eslint-disable-next-line @typescript-eslint/require-await -- 没有可等待的
    async execute(): Promise<Record<string, unknown>> {
      this.calls += 1;
      return { new_version: 4, note_id: "N-1" };
    }
  }

  function crmGateway(): { gateway: LocalGateway; adapter: CountingAdapter } {
    const adapter = new CountingAdapter();
    const adapters = new AdapterRegistry();
    adapters.register(adapter);
    const registry = new CapabilityRegistry();
    registry.registerAll([loadContract(join(EXAMPLES, "crm.customer.update_note.json"))], {
      publish: true,
    });
    return { gateway: new LocalGateway(registry, adapters, new Auditor()), adapter };
  }

  const NOTE = { customer_id: "C-1001", note: "跟进", expected_version: 3 };

  it("超长、含非法字符或空的幂等键在网关层被拒", async () => {
    const { gateway, adapter } = crmGateway();
    const actor = actorFor(makeIdp(), "U-1001");

    // 空串按"缺少幂等键"处理（与 Python 的 `if not idempotency_key` 一致）；
    // 其余格式非法的键单独指出字段名。
    for (const key of ["", "a".repeat(129), "has space", "has/slash", "中文键"]) {
      const error = await gateway
        .invoke(actor, "crm.customer.update_note", NOTE, { idempotencyKey: key })
        .catch((cause: unknown) => cause);

      expect(error, JSON.stringify(key)).toBeInstanceOf(ValidationError);
      const details = (error as ValidationError).details;
      expect(details["capability_id"], JSON.stringify(key)).toBe("crm.customer.update_note");
      if (key === "") {
        expect((error as Error).message).toContain("必须携带幂等键");
      } else {
        expect(details["field"], JSON.stringify(key)).toBe("idempotency_key");
      }
    }

    // 一次都没到执行端
    expect(adapter.calls).toBe(0);
  });

  it("合法字符集的键被接受", async () => {
    const { gateway, adapter } = crmGateway();
    const actor = actorFor(makeIdp(), "U-1001");

    await gateway.invoke(actor, "crm.customer.update_note", NOTE, {
      idempotencyKey: "A.b_c:d-1",
    });

    expect(adapter.calls).toBe(1);
  });
});
