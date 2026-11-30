/**
 * 网关：能力发现与调用的唯一入口。
 *
 * GatewayPort 是刻意抽出来的接口。真实落地时后面挂的是 Obot，
 * 但 Master Agent 与业务适配器只认这个接口，不认 Obot 的私有 API——
 * 这样换网关不用改业务代码，也不会被某个网关的权限模型绑定。
 *
 * 对应 poc-python-final:poc/src/portico_poc/gateway.py。偏差 D-02：线程池超时改为
 * Promise.race + AbortController，超时后适配器会收到中止信号。
 */
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

import type { CapabilityContract, CapabilitySummary } from "@portico/contract";
import { validateInput } from "@portico/contract";

import type { Adapter, AdapterRegistry } from "./adapter.ts";
import { ExecutionContext as Context } from "./adapter.ts";
import type { AuditDecision, AuditResultStatus, AuditSink } from "./audit.ts";
import { MemoryAuditSink, retentionDeadline } from "./audit.ts";
import { Forbidden, PorticoError, UpstreamUnavailable, ValidationError } from "./errors.ts";
import type { Actor } from "./identity.ts";
import { isValidIdempotencyKey, MAX_IDEMPOTENCY_KEY_LENGTH } from "./idempotency.ts";
import type { IdempotencyStore } from "./idempotency-store.ts";
import { MemoryIdempotencyStore } from "./idempotency-store.ts";
import { authorize } from "./policy.ts";
import type { PolicyDecision } from "./policy.ts";
import type { CapabilityRegistry } from "./registry.ts";

// 审计与幂等的类型定义在各自的模块里；这里重新导出，调用方不必改导入路径。
export type { AuditSink } from "./audit.ts";
export { AuditEvent, Auditor, MemoryAuditSink } from "./audit.ts";
export type { IdempotencyStore } from "./idempotency-store.ts";
export { MemoryIdempotencyStore } from "./idempotency-store.ts";

// 未授权与不存在返回完全相同的信息：否则攻击者可以用"报错不同"来枚举能力目录
const HIDDEN_MESSAGE = "能力不存在或无权访问";

function hexId(length: number): string {
  return randomUUID().replaceAll("-", "").slice(0, length);
}

export class InvocationResult {
  readonly invocationId: string;
  readonly traceId: string;
  readonly status: string;
  readonly capabilityId: string;
  readonly version: string;
  readonly result: Readonly<Record<string, unknown>>;
  readonly policyDecision: string;

  constructor(init: {
    readonly invocationId: string;
    readonly traceId: string;
    readonly status: string;
    readonly capabilityId: string;
    readonly version: string;
    readonly result: Readonly<Record<string, unknown>>;
    readonly policyDecision?: string;
  }) {
    this.invocationId = init.invocationId;
    this.traceId = init.traceId;
    this.status = init.status;
    this.capabilityId = init.capabilityId;
    this.version = init.version;
    this.result = init.result;
    this.policyDecision = init.policyDecision ?? "allow";
  }
}

export interface InvokeOptions {
  readonly idempotencyKey?: string | null;
  readonly version?: string;
}

/** Master Agent 只依赖这三个方法。 */
export interface GatewayPort {
  discover(actor: Actor): CapabilitySummary[];
  invoke(
    actor: Actor,
    capabilityId: string,
    params: Readonly<Record<string, unknown>>,
    options?: InvokeOptions,
  ): Promise<InvocationResult>;
}

/**
 * 进程内实现，用于在没有 Obot 的情况下把鉴权链跑通并留证。
 *
 * 只依赖 `AuditSink` 与 `IdempotencyStore` 两个接口：换 Postgres 实现不用改这里。
 */
export class LocalGateway implements GatewayPort {
  readonly auditor: AuditSink;
  readonly idempotencyStore: IdempotencyStore;
  readonly #registry: CapabilityRegistry;
  readonly #adapters: AdapterRegistry;

  constructor(
    registry: CapabilityRegistry,
    adapters: AdapterRegistry,
    auditor: AuditSink = new MemoryAuditSink(),
    idempotencyStore: IdempotencyStore = new MemoryIdempotencyStore(),
  ) {
    this.#registry = registry;
    this.#adapters = adapters;
    this.auditor = auditor;
    this.idempotencyStore = idempotencyStore;
  }

  // ---- 发现 ----
  discover(actor: Actor): CapabilitySummary[] {
    return this.#registry.discover(actor);
  }

  // ---- 调用 ----
  async invoke(
    actor: Actor,
    capabilityId: string,
    params: Readonly<Record<string, unknown>>,
    options: InvokeOptions = {},
  ): Promise<InvocationResult> {
    const traceId = `trc_${hexId(16)}`;
    const started = performance.now();
    const idempotencyKey = options.idempotencyKey ?? null;

    const contract = await this.#resolve(actor, capabilityId, options.version, traceId);
    const decision = await this.#authorizeOrDeny(actor, contract, params, traceId, started);

    // 先鉴权再校验入参：反过来会把 schema 细节泄露给无权限的调用方
    validateInput(contract, params);

    if (contract.sideEffect !== "none") {
      if (!idempotencyKey) {
        throw new ValidationError(`能力 ${capabilityId} 有业务副作用，必须携带幂等键`, {
          details: { capability_id: capabilityId },
        });
      }
      // D-34：键由模型自填，只判非空的话一个 900KB 的字符串也能进内存流水。
      // 长度与字符集在这里强制，MCP 注入的 schema 用的是同一份定义。
      if (!isValidIdempotencyKey(idempotencyKey)) {
        throw new ValidationError(
          `幂等键不合法：只允许字母、数字与 . _ : -，长度 1–${String(MAX_IDEMPOTENCY_KEY_LENGTH)}`,
          { details: { field: "idempotency_key", capability_id: capabilityId } },
        );
      }
    }

    const controller = new AbortController();
    // 即使 policy 没产出 effectiveParams，也拷一份：适配器拿到的不该是调用方（或
    // MCP 协议层）传进来的那个对象，否则对它的任何改动都会反向影响上游。
    // 用 null 原型：上游对象若被污染过原型，这里也一并切断。
    const effectiveParams = Object.assign(
      Object.create(null) as Record<string, unknown>,
      Object.keys(decision.effectiveParams).length > 0 ? decision.effectiveParams : params,
    );
    const context = new Context({
      actor,
      contract,
      params: effectiveParams,
      dataScope: decision.dataScope,
      idempotencyKey,
      traceId,
      deadlineMs: contract.timeoutMs,
      signal: controller.signal,
    });

    let adapter: Adapter;
    try {
      adapter = this.#adapters.get(contract.adapterRef);
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : String(cause);
      // 适配器缺失属于"执行端配置错误"，审计里按失败记（不是拒绝）
      await this.#audit(actor, contract, params, "deny", reason, traceId, "failed", started);
      throw new UpstreamUnavailable(reason, { cause });
    }

    let payload: Readonly<Record<string, unknown>>;
    try {
      payload = await this.#runWithTimeout(adapter, context, contract.timeoutMs, controller);
    } catch (error) {
      // 业务拒绝也要留痕：审计的价值一半在于记录"谁被拒了、为什么"
      if (error instanceof PorticoError) {
        await this.#audit(actor, contract, params, "allow", error.code, traceId, "failed", started);
      }
      throw error;
    }

    await this.#audit(actor, contract, params, "allow", "ok", traceId, "succeeded", started);

    return new InvocationResult({
      invocationId: `inv_${hexId(12)}`,
      traceId,
      status: "succeeded",
      capabilityId: contract.capabilityId,
      version: contract.version,
      result: payload,
    });
  }

  // ---- 内部 ----

  async #resolve(
    actor: Actor,
    capabilityId: string,
    version: string | undefined,
    traceId: string,
  ): Promise<CapabilityContract> {
    const contract =
      version !== undefined
        ? this.#registry.get(capabilityId, version)
        : this.#registry.latest(capabilityId);

    // 不存在 / 未发布 / 无权限，一律同一个响应，且都要审计
    if (contract === null || !this.#registry.canDiscover(actor, contract)) {
      await this.auditor.record({
        orgId: actor.orgId,
        actorId: actor.subjectId,
        capabilityId,
        operation: "invoke",
        phase: "outcome",
        resourceId: null,
        decision: "deny",
        reason: "capability_unavailable",
        traceId,
        resultStatus: "rejected",
      });
      throw new Forbidden(HIDDEN_MESSAGE);
    }

    return contract;
  }

  async #authorizeOrDeny(
    actor: Actor,
    contract: CapabilityContract,
    params: Readonly<Record<string, unknown>>,
    traceId: string,
    started: number,
  ): Promise<PolicyDecision> {
    const decision = authorize(actor, contract, params);
    if (decision.allowed) {
      return decision;
    }
    await this.#audit(
      actor,
      contract,
      params,
      "deny",
      decision.reason,
      traceId,
      "rejected",
      started,
    );
    throw new Forbidden(decision.reason);
  }

  /**
   * 超时由网关强制，不依赖适配器自觉。
   *
   * 偏差 D-02：Python 的线程无法被真正杀死，超时后仍可能在后台跑完；
   * 这里在超时的同时 abort，适配器（若能响应 signal）会尽快停下来。
   */
  async #runWithTimeout(
    adapter: Adapter,
    context: Context,
    timeoutMs: number,
    controller: AbortController,
  ): Promise<Readonly<Record<string, unknown>>> {
    const startedAt = performance.now();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const timeoutError = (): UpstreamUnavailable =>
      new UpstreamUnavailable(`适配器执行超过 ${String(timeoutMs)}ms 上限`, {
        details: { trace_id: context.traceId },
      });

    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = timeoutError();
        controller.abort(error);
        reject(error);
      }, timeoutMs);
    });

    try {
      const payload = await Promise.race([adapter.execute(context), timeout]);

      // D-11：await 之后再复核一次耗时。同步忙等（或 worker 之外的重计算）会把
      // 事件循环占满，计时器根本没机会触发，Promise.race 会被那个"准时"的结果赢下。
      // 不补这一刀，一次超时的调用会被标成 succeeded——比"晚到"危险得多。
      if (performance.now() - startedAt > timeoutMs) {
        const error = timeoutError();
        controller.abort(error);
        throw error;
      }

      return payload;
    } catch (error) {
      // 失败分支同样要复核耗时：适配器往往正是因为超时才抛错（连接被掐、上游 504）。
      // 这时把它的原始错误报上去，调用方会当成业务失败去重试，而实际原因是超时。
      if (!(error instanceof UpstreamUnavailable) && performance.now() - startedAt > timeoutMs) {
        const timeoutFailure = timeoutError();
        controller.abort(timeoutFailure);
        throw timeoutFailure;
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async #audit(
    actor: Actor,
    contract: CapabilityContract,
    params: Readonly<Record<string, unknown>>,
    decision: AuditDecision,
    reason: string,
    traceId: string,
    resultStatus: AuditResultStatus,
    started: number | null,
    phase: "attempt" | "outcome" = "outcome",
  ): Promise<void> {
    const now = new Date();
    await this.auditor.record({
      orgId: actor.orgId,
      actorId: actor.subjectId,
      capabilityId: contract.capabilityId,
      capabilityVersion: contract.version,
      operation: "invoke",
      phase,
      resourceId: resourceIdOf(params),
      decision,
      reason,
      traceId,
      resultStatus,
      latencyMs: started === null ? 0 : Math.trunc(performance.now() - started),
      occurredAt: now,
      retentionUntil: retentionDeadline(contract.raw["audit_policy"] === undefined ? null : (contract.raw["audit_policy"] as Record<string, unknown>)["retention_days"], now),
    });
  }
}

function resourceIdOf(params: Readonly<Record<string, unknown>>): string | null {
  for (const key of ["customer_id", "order_id", "region"]) {
    // Object.hasOwn：in 会命中原型链，把不属于这次调用的值记进审计
    if (Object.hasOwn(params, key)) {
      return String(params[key]);
    }
  }
  return null;
}
