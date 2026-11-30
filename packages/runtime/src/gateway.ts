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
import { canonicalDigest } from "./canonical.ts";
import {
  Forbidden,
  IdempotencyConflict,
  PorticoError,
  UpstreamUnavailable,
  ValidationError,
} from "./errors.ts";
import type { Actor } from "./identity.ts";
import { isValidIdempotencyKey, MAX_IDEMPOTENCY_KEY_LENGTH } from "./idempotency.ts";
import type { ClaimResult, IdempotencyRecord, IdempotencyScope, IdempotencyStore } from "./idempotency-store.ts";
import { MemoryIdempotencyStore, leaseExpired } from "./idempotency-store.ts";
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

/** 幂等记录的保留期：默认 24 小时（设计 §10 第 4 条）。 */
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

/** 执行租约的额外余量：租约 = 能力超时 + 这个值，避免执行中就被判成 uncertain。 */
export const LEASE_GRACE_MS = 60 * 1000;

/**
 * 哪些错误算"适配器在产生副作用之前就拒绝了"。
 *
 * 这些情况下可以删掉幂等占位、让调用方用同一个键重试。其余（超时、上游不可用、
 * 限流、未知异常）一律按 uncertain 处理——不知道有没有写成功，就不能再执行一次。
 */
const BUSINESS_REJECTION_CODES: ReadonlySet<string> = new Set([
  "FORBIDDEN",
  "VALIDATION_ERROR",
  "VERSION_CONFLICT",
  "IDEMPOTENCY_CONFLICT",
]);

function isBusinessRejection(code: string): boolean {
  return BUSINESS_REJECTION_CODES.has(code);
}

/** 审计里的 reason：平台错误用错误码，其余用 INTERNAL（不落原始文案，可能带上游数据）。 */
function reasonOf(error: unknown): string {
  return error instanceof PorticoError ? error.code : "INTERNAL";
}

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

  /**
   * 一次调用。顺序与设计 §5 一致：
   *
   *   resolve → authorize → validateInput → 幂等键检查
   *          →（写操作）占位 → attempt 审计 → 调适配器 → outcome 审计
   *
   * 前四步的失败都要审计（P3）。只读操作不占位、没有 attempt，只记一条 outcome，
   * 而且**审计写不进去就不返回数据**（fail-closed）。
   */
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
    try {
      validateInput(contract, params);
    } catch (error) {
      await this.#auditDeny(actor, contract, params, "VALIDATION_ERROR", traceId, started);
      throw error;
    }

    const isWrite = contract.sideEffect !== "none";
    // 写操作的键：校验通过后放进这个局部变量，后面就不用类型断言了
    let writeKey: string | null = null;
    if (isWrite) {
      if (!idempotencyKey) {
        await this.#auditDeny(actor, contract, params, "VALIDATION_ERROR", traceId, started);
        throw new ValidationError(`能力 ${capabilityId} 有业务副作用，必须携带幂等键`, {
          details: { capability_id: capabilityId },
        });
      }
      // D-34：键由模型自填，只判非空的话一个 900KB 的字符串也能进内存流水。
      if (!isValidIdempotencyKey(idempotencyKey)) {
        await this.#auditDeny(actor, contract, params, "VALIDATION_ERROR", traceId, started);
        throw new ValidationError(
          `幂等键不合法：只允许字母、数字与 . _ : -，长度 1–${String(MAX_IDEMPOTENCY_KEY_LENGTH)}`,
          { details: { field: "idempotency_key", capability_id: capabilityId } },
        );
      }
      writeKey = idempotencyKey;
    }

    // 即使 policy 没产出 effectiveParams，也拷一份：适配器拿到的不该是调用方（或
    // MCP 协议层）传进来的那个对象，否则对它的任何改动都会反向影响上游。
    // 用 null 原型：上游对象若被污染过原型，这里也一并切断。
    const effectiveParams = Object.assign(
      Object.create(null) as Record<string, unknown>,
      Object.keys(decision.effectiveParams).length > 0 ? decision.effectiveParams : params,
    );

    const controller = new AbortController();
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
      await this.#auditDeny(actor, contract, params, "UPSTREAM_UNAVAILABLE", traceId, started, "failed");
      throw new UpstreamUnavailable(reason, { cause });
    }

    if (!isWrite) {
      return this.#invokeRead(actor, contract, params, context, adapter, controller, traceId, started);
    }
    if (writeKey === null) {
      // 校验通过后才会走到这里；留着是为了让类型收窄成立，不是可绕过的分支
      throw new ValidationError("写操作缺少幂等键");
    }

    return this.#invokeWrite(
      actor,
      contract,
      params,
      context,
      adapter,
      controller,
      writeKey,
      traceId,
      started,
    );
  }

  /** 只读：一条 outcome 审计；审计写不进去就不返回数据。 */
  async #invokeRead(
    actor: Actor,
    contract: CapabilityContract,
    params: Readonly<Record<string, unknown>>,
    context: Context,
    adapter: Adapter,
    controller: AbortController,
    traceId: string,
    started: number,
  ): Promise<InvocationResult> {
    let payload: Readonly<Record<string, unknown>>;
    try {
      payload = await this.#runWithTimeout(adapter, context, contract.timeoutMs, controller);
    } catch (error) {
      // 失败也留痕，但审计失败不覆盖原始错误：调用方该看到真实原因
      await this.#auditOutcomeSwallowing(
        actor,
        contract,
        params,
        reasonOf(error),
        traceId,
        started,
        "failed",
      );
      throw error;
    }

    await this.#auditOutcomeOrFail(actor, contract, params, "ok", traceId, started, "succeeded");
    return this.#succeeded(contract, payload, traceId);
  }

  /** 写操作：占位 → attempt 审计 → 执行 → 收尾 + outcome 审计。 */
  async #invokeWrite(
    actor: Actor,
    contract: CapabilityContract,
    params: Readonly<Record<string, unknown>>,
    context: Context,
    adapter: Adapter,
    controller: AbortController,
    idempotencyKey: string,
    traceId: string,
    started: number,
  ): Promise<InvocationResult> {
    const scope: IdempotencyScope = {
      orgId: actor.orgId,
      actorId: actor.subjectId,
      capabilityId: contract.capabilityId,
      idempotencyKey,
    };

    // D-20：canonicalDigest 对超出 2^53-1 的整数抛 ValidationError
    let digest: string;
    try {
      digest = canonicalDigest(context.params);
    } catch (error) {
      await this.#auditDeny(actor, contract, params, "VALIDATION_ERROR", traceId, started);
      throw error;
    }

    let claim: ClaimResult;
    try {
      claim = await this.idempotencyStore.claim({
        scope,
        requestDigest: digest,
        traceId,
        // 租约要长于能力自己的超时上限，否则还在执行就被判成 uncertain
        leaseMs: contract.timeoutMs + LEASE_GRACE_MS,
        ttlMs: IDEMPOTENCY_TTL_MS,
      });
    } catch (cause) {
      // 占位失败就不执行：拿不到"至多一次"的保证，宁可拒绝
      await this.#auditDeny(actor, contract, params, "UPSTREAM_UNAVAILABLE", traceId, started);
      throw new UpstreamUnavailable("幂等记录写入失败，已拒绝执行", { cause });
    }

    if (claim.kind === "existing") {
      return this.#handleExisting(actor, contract, params, claim.record, digest, traceId, started);
    }

    // attempt 审计：写不进去就撤销占位并拒绝，绝不调适配器
    try {
      await this.#audit(
        actor,
        contract,
        params,
        "allow",
        "execute",
        traceId,
        "pending",
        started,
        "attempt",
      );
    } catch (cause) {
      await this.idempotencyStore.release(scope);
      throw new UpstreamUnavailable("审计写入失败，未执行能力", { cause });
    }

    let payload: Readonly<Record<string, unknown>>;
    try {
      payload = await this.#runWithTimeout(adapter, context, contract.timeoutMs, controller);
    } catch (error) {
      if (error instanceof PorticoError && isBusinessRejection(error.code)) {
        // 适配器在产生副作用之前就拒绝了：删除占位，允许用同一个键重试
        await this.idempotencyStore.release(scope);
        await this.#auditOutcomeSwallowing(
          actor,
          contract,
          params,
          error.code,
          traceId,
          started,
          "failed",
        );
        throw error;
      }

      // 超时或未知异常：结果不确定，之后不再重新执行（P6）
      await this.idempotencyStore.markUncertain(scope);
      await this.#auditOutcomeSwallowing(
        actor,
        contract,
        params,
        reasonOf(error),
        traceId,
        started,
        "failed",
      );
      throw error;
    }

    // restricted 数据不缓存：重放时只能告诉调用方"已执行"
    const cacheable = contract.dataClassification !== "restricted";
    await this.idempotencyStore.complete(scope, cacheable ? payload : null);

    await this.#auditOutcomeOrFail(actor, contract, params, "ok", traceId, started, "succeeded");
    return this.#succeeded(contract, payload, traceId);
  }

  /** 已有幂等记录时的分支（设计 §5 的分支表）。 */
  async #handleExisting(
    actor: Actor,
    contract: CapabilityContract,
    params: Readonly<Record<string, unknown>>,
    record: IdempotencyRecord,
    digest: string,
    traceId: string,
    started: number,
  ): Promise<InvocationResult> {
    if (record.requestDigest !== digest) {
      await this.#auditDeny(actor, contract, params, "IDEMPOTENCY_CONFLICT", traceId, started);
      throw new IdempotencyConflict(
        "同一幂等键提交了不同参数，已拒绝；请使用新的幂等键发起新指令",
      );
    }

    if (record.state === "succeeded") {
      await this.#auditOutcomeOrFail(
        actor,
        contract,
        params,
        "idempotent_replay",
        traceId,
        started,
        "succeeded",
      );
      return this.#replay(contract, record, traceId);
    }

    if (record.state === "uncertain" || leaseExpired(record)) {
      if (record.state !== "uncertain") {
        // 租约过期但状态还是 in_progress：执行者可能已写完没来得及收尾。
        // 落成 uncertain，之后不再重新执行。
        await this.idempotencyStore.markUncertain(record.scope);
      }
      await this.#auditOutcomeSwallowing(
        actor,
        contract,
        params,
        "UPSTREAM_UNAVAILABLE",
        traceId,
        started,
        "failed",
      );
      throw new UpstreamUnavailable(
        "上一次执行的结果未知（可能已生效），需人工核对后再决定是否重试",
        { details: { trace_id: record.traceId } },
      );
    }

    // in_progress 且租约仍在：正在执行，让调用方稍后重试
    await this.#auditOutcomeSwallowing(
      actor,
      contract,
      params,
      "IDEMPOTENCY_CONFLICT",
      traceId,
      started,
      "rejected",
    );
    throw new IdempotencyConflict("同一幂等键的请求正在执行中，请稍后重试", {
      details: { retryable: true, trace_id: record.traceId },
    });
  }

  #replay(
    contract: CapabilityContract,
    record: IdempotencyRecord,
    traceId: string,
  ): InvocationResult {
    // restricted 不缓存响应：只告诉调用方"已经执行过"，以及首次执行的 trace
    const result =
      record.response === null
        ? { already_executed: true, trace_id: record.traceId }
        : (record.response as Readonly<Record<string, unknown>>);

    return new InvocationResult({
      invocationId: `inv_${hexId(12)}`,
      traceId,
      status: "succeeded",
      capabilityId: contract.capabilityId,
      version: contract.version,
      result,
    });
  }

  #succeeded(
    contract: CapabilityContract,
    payload: Readonly<Record<string, unknown>>,
    traceId: string,
  ): InvocationResult {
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
      // 这里拿不到契约，所以不能用 #auditDeny（它需要 contract 的版本与保留期）。
      // 审计失败必须吞掉：拒绝本身是安全的，不能让"记不下来"变成放行，
      // 也不能让审计故障盖掉本该返回的 Forbidden。
      try {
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
      } catch {
        // 有意吞掉
      }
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

  /**
   * 成功路径的 outcome 审计：写不进去就不返回数据（设计 §5 的 fail-closed）。
   *
   * 抛的是 UpstreamUnavailable：调用方看到的是"上游不可用"，而不是一个静默的空结果。
   */
  async #auditOutcomeOrFail(
    actor: Actor,
    contract: CapabilityContract,
    params: Readonly<Record<string, unknown>>,
    reason: string,
    traceId: string,
    started: number,
    resultStatus: AuditResultStatus,
  ): Promise<void> {
    try {
      await this.#audit(actor, contract, params, "allow", reason, traceId, resultStatus, started);
    } catch (cause) {
      throw new UpstreamUnavailable("审计写入失败，已拒绝返回结果", { cause });
    }
  }

  /**
   * 失败路径的 outcome 审计：吞掉审计错误。
   *
   * 这条路径上我们本来就不返回数据，抛审计错误只会把真实原因盖掉。
   */
  async #auditOutcomeSwallowing(
    actor: Actor,
    contract: CapabilityContract,
    params: Readonly<Record<string, unknown>>,
    reason: string,
    traceId: string,
    started: number,
    resultStatus: AuditResultStatus,
  ): Promise<void> {
    try {
      await this.#audit(actor, contract, params, "allow", reason, traceId, resultStatus, started);
    } catch {
      // 有意吞掉：见上
    }
  }

  /**
   * 拒绝类事件：审计失败仍然拒绝。
   *
   * 拒绝本身是安全的——不返回数据、不执行能力。这时候因为"记不下来"就改判放行，
   * 等于让审计故障变成一次越权。
   */
  async #auditDeny(
    actor: Actor,
    contract: CapabilityContract,
    params: Readonly<Record<string, unknown>>,
    reason: string,
    traceId: string,
    started: number,
    resultStatus: AuditResultStatus = "rejected",
  ): Promise<void> {
    try {
      await this.#audit(actor, contract, params, "deny", reason, traceId, resultStatus, started);
    } catch {
      // 有意吞掉：见上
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
