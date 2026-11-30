/**
 * 适配器接口。
 *
 * 适配器是"第二条鉴权链"的落点。它拿到的 ExecutionContext 里有两个必须被区别对待的字段：
 *
 *     ctx.actor        —— 网关验过签的主体，可信
 *     ctx.params       —— 模型生成的参数，不可信
 *     ctx.dataScope    —— 网关按主体解析出的范围，可信
 *
 * 第二层过滤必须基于 actor / dataScope，**不能**基于 params 里出现的任何身份字段。
 *
 * 对应 poc/src/portico_poc/adapters/base.py。偏差 D-02：网关超时后通过
 * `signal` 通知适配器停止，Python 版只能丢下线程不管。
 */
import type { CapabilityContract } from "@portico/contract";

import type { Actor } from "./identity.ts";

const EMPTY_SCOPE: ReadonlySet<string> = new Set<string>();

export class ExecutionContext {
  readonly actor: Actor;
  /**
   * 能力契约。可以为 null：P04 的"直连适配器"用例刻意绕开网关与 schema，
   * 只验证适配器自己的第二层过滤是否成立（对应 Python 版传 contract=None）。
   */
  readonly contract: CapabilityContract | null;
  readonly params: Readonly<Record<string, unknown>>;
  readonly dataScope: Readonly<Record<string, ReadonlySet<string>>>;
  readonly idempotencyKey: string | null;
  readonly traceId: string;
  readonly deadlineMs: number;
  /** D-02：网关超时后会被 abort，适配器应尽快停止并把资源还回去。 */
  readonly signal: AbortSignal;

  constructor(init: {
    readonly actor: Actor;
    readonly contract: CapabilityContract | null;
    readonly params: Readonly<Record<string, unknown>>;
    readonly dataScope: Readonly<Record<string, ReadonlySet<string>>>;
    readonly idempotencyKey: string | null;
    readonly traceId: string;
    readonly deadlineMs: number;
    readonly signal: AbortSignal;
  }) {
    this.actor = init.actor;
    this.contract = init.contract;
    this.params = init.params;
    this.dataScope = init.dataScope;
    this.idempotencyKey = init.idempotencyKey;
    this.traceId = init.traceId;
    this.deadlineMs = init.deadlineMs;
    this.signal = init.signal;
  }

  scoped(dimension: string): ReadonlySet<string> {
    return this.dataScope[dimension] ?? EMPTY_SCOPE;
  }

  /** 第二层过滤的统一入口。适配器用它，而不是自己比较字符串。 */
  withinScope(dimension: string, value: string): boolean {
    return this.scoped(dimension).has(value);
  }
}

/** adapterRef 必须与能力契约里的 adapter_ref 一致。 */
export interface Adapter {
  readonly ref: string;
  /**
   * 返回结果或结果的 Promise。允许同步实现是刻意的：Python 版的适配器都是同步的，
   * 等价移植不该因为网关用 Promise 做超时就把每个适配器都改成 async。
   * 注意同步适配器会阻塞事件循环，超时无法抢占——与 Python 的线程"杀不掉"是同一类局限。
   */
  execute(ctx: ExecutionContext): Record<string, unknown> | Promise<Record<string, unknown>>;
}

/** 对应 Python 的 LookupError：契约已注册但执行端缺失。 */
export class MissingAdapterError extends Error {
  constructor(ref: string) {
    super(`未找到适配器 ${ref}（能力契约已注册但执行端缺失）`);
    this.name = "MissingAdapterError";
  }
}

/** adapterRef -> adapter 实例。真实实现里这是插件发现，这里是显式注册。 */
export class AdapterRegistry {
  readonly #adapters = new Map<string, Adapter>();

  register(adapter: Adapter): void {
    if (this.#adapters.has(adapter.ref)) {
      throw new Error(`适配器 ${adapter.ref} 重复注册`);
    }
    this.#adapters.set(adapter.ref, adapter);
  }

  get(ref: string): Adapter {
    const adapter = this.#adapters.get(ref);
    if (adapter === undefined) {
      throw new MissingAdapterError(ref);
    }
    return adapter;
  }
}
