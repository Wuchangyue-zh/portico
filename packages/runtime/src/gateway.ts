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
import { AUDIT_REASON_CODES, clampReasonDetail, reasonCodeFromErrorCode } from "./audit-reason.ts";
import type { AuditReasonCode } from "./audit-reason.ts";
import { MemoryAuditSink, retentionDeadline } from "./audit.ts";
import { canonicalDigest } from "./canonical.ts";
import {
  AlreadyExecuted,
  AuditUnavailable,
  Forbidden,
  IdempotencyConflict,
  PorticoError,
  UpstreamUnavailable,
  ValidationError,
} from "./errors.ts";
import type { Actor } from "./identity.ts";
import { isValidIdempotencyKey, MAX_IDEMPOTENCY_KEY_LENGTH } from "./idempotency.ts";
import type { ClaimResult, IdempotencyRecord, IdempotencyScope, IdempotencyStore } from "./idempotency-store.ts";
import { ClaimRaceError, MemoryIdempotencyStore, isKnownIdempotencyState, leaseExpired } from "./idempotency-store.ts";
import { authorize } from "./policy.ts";
import type { PolicyDecision } from "./policy.ts";
import type { AccessGuard } from "./policy-source.ts";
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

/** 占位冲突后的重试次数（§16.4 / S-2）。首试之外再试这么多次。 */
export const CLAIM_RETRY_LIMIT = 3;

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

/**
 * 审计里的原因码：平台错误按映射表转换，其余一律 INTERNAL。
 *
 * 不落原始文案——它可能带上游数据（客户名、订单号、SQL 片段）。
 */
function reasonOf(error: unknown): AuditReasonCode {
  return error instanceof PorticoError
    ? reasonCodeFromErrorCode(error.code)
    : AUDIT_REASON_CODES.INTERNAL;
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
export interface LocalGatewayOptions {
  /**
   * 结构化日志（一行一个 JSON）。审计写失败、幂等收尾被拒这类"被吞掉的错误"
   * 没有别的出口，只能记在这里——否则运维完全看不到。
   */
  readonly logger?: (line: string) => void;
  /**
   * 停用名单（员工停用、能力临时停用）。在鉴权之前检查，拒绝会写审计。
   * 缺省不检查（code 策略来源）。
   */
  readonly accessGuard?: AccessGuard;
}

export class LocalGateway implements GatewayPort {
  readonly auditor: AuditSink;
  readonly idempotencyStore: IdempotencyStore;
  readonly #registry: CapabilityRegistry;
  readonly #adapters: AdapterRegistry;
  readonly #logger: (line: string) => void;
  readonly #guard: AccessGuard | null;

  constructor(
    registry: CapabilityRegistry,
    adapters: AdapterRegistry,
    auditor: AuditSink = new MemoryAuditSink(),
    idempotencyStore: IdempotencyStore = new MemoryIdempotencyStore(),
    options: LocalGatewayOptions = {},
  ) {
    this.#registry = registry;
    this.#adapters = adapters;
    this.auditor = auditor;
    this.idempotencyStore = idempotencyStore;
    this.#logger = options.logger ?? ((): void => { /* 默认不输出 */ });
    this.#guard = options.accessGuard ?? null;
  }

  #log(event: string, reason: string, traceId: string, extra: Record<string, unknown> = {}): void {
    try {
      this.#logger(JSON.stringify({ event, reason, trace: traceId, ...extra }));
    } catch {
      // 日志不能拖垮请求
    }
  }

  // ---- 发现 ----
  discover(actor: Actor): CapabilitySummary[] {
    const guard = this.#guard;
    const visible = this.#registry.discover(actor);
    // 停用的员工看不到任何能力，停用的能力对谁都不可见
    return guard === null
      ? visible
      : visible.filter((summary) => guard.check(actor, summary.capability_id) === null);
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
      // EXIT:1
      await this.#auditDeny(actor, contract, params, AUDIT_REASON_CODES.VALIDATION_ERROR, traceId, started);
      throw error;
    }

    const isWrite = contract.sideEffect !== "none";
    // 写操作的键：校验通过后放进这个局部变量，后面就不用类型断言了
    let writeKey: string | null = null;
    if (isWrite) {
      if (!idempotencyKey) {
        // EXIT:2
        await this.#auditDeny(actor, contract, params, AUDIT_REASON_CODES.VALIDATION_ERROR, traceId, started);
        throw new ValidationError(`能力 ${capabilityId} 有业务副作用，必须携带幂等键`, {
          details: { capability_id: capabilityId },
        });
      }
      // D-34：键由模型自填，只判非空的话一个 900KB 的字符串也能进内存流水。
      if (!isValidIdempotencyKey(idempotencyKey)) {
        // EXIT:3
        await this.#auditDeny(actor, contract, params, AUDIT_REASON_CODES.VALIDATION_ERROR, traceId, started);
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
      // EXIT:4
      await this.#auditDeny(actor, contract, params, AUDIT_REASON_CODES.UPSTREAM_UNAVAILABLE, traceId, started, "failed");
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
      // EXIT:5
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

    // EXIT:6
    await this.#auditOutcomeOrFail(
      actor,
      contract,
      params,
      AUDIT_REASON_CODES.OK,
      traceId,
      started,
      "succeeded",
    );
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
      // EXIT:7
      await this.#auditDeny(actor, contract, params, AUDIT_REASON_CODES.VALIDATION_ERROR, traceId, started);
      throw error;
    }

    const claim = await this.#claimWithRetry(
      {
        scope,
        requestDigest: digest,
        traceId,
        // 租约要长于能力自己的超时上限，否则还在执行就被判成 uncertain
        leaseMs: contract.timeoutMs + LEASE_GRACE_MS,
        ttlMs: IDEMPOTENCY_TTL_MS,
      },
      { actor, contract, params, traceId, started },
    );

    if (claim.kind === "existing") {
      return this.#handleExisting(actor, contract, params, claim.record, digest, traceId, started);
    }

    // attempt 审计：写不进去就撤销占位并拒绝，绝不调适配器
    try {
      // EXIT:8
      await this.#audit(
        actor,
        contract,
        params,
        "allow",
        AUDIT_REASON_CODES.OK,
        traceId,
        "pending",
        started,
        "attempt",
      );
    } catch (cause) {
      // 撤销占位；匹配不上只记日志（记录已经被别人接管，不能动）
      await this.#releaseBestEffort(scope, traceId, contract.capabilityId);
      this.#log("audit.write_failed", auditFailureReason(cause), traceId, {
        capability: contract.capabilityId,
        phase: "attempt",
      });
      throw new AuditUnavailable("审计写入失败，未执行能力；请稍后用同一个幂等键重试", {
        details: { executed: false, retry_with_same_key: true, trace_id: traceId },
        cause,
      });
    }

    let payload: Readonly<Record<string, unknown>>;
    try {
      payload = await this.#runWithTimeout(adapter, context, contract.timeoutMs, controller);
    } catch (error) {
      if (error instanceof PorticoError && isBusinessRejection(error.code)) {
        // 适配器在产生副作用之前就拒绝了：删除占位，允许用同一个键重试。
        // release 失败只能记日志——原始业务错误比"占位没删掉"更重要，
        // 而且残留的 in_progress 会在租约到期后按 uncertain 处理，不会重复执行。
        try {
          if (!(await this.idempotencyStore.release(scope, traceId))) {
            this.#log("idempotency.stale_finalize", "release_no_match", traceId, {
              capability: contract.capabilityId,
            });
          }
        } catch (cause) {
          this.#log("idempotency.release_failed", auditFailureReason(cause), traceId, {
            capability: contract.capabilityId,
          });
        }
        // EXIT:9
        await this.#auditOutcomeSwallowing(
          actor,
          contract,
          params,
          reasonCodeFromErrorCode(error.code),
          traceId,
          started,
          "failed",
        );
        throw error;
      }

      // 超时或未知异常：结果不确定，之后不再重新执行（P6）
      await this.#markUncertainBestEffort(scope, traceId);
      // EXIT:10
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

    // C-3 第 1 条：收尾本身失败时，记录还停在 in_progress。适配器**已经执行过**，
    // 所以不能把这次当成普通失败——尽力标成 uncertain，之后的同名重放就不会再执行。
    let finalized: boolean;
    try {
      finalized = await this.idempotencyStore.complete(scope, cacheable ? payload : null, traceId);
    } catch (cause) {
      await this.#markUncertainBestEffort(scope, traceId);
      // EXIT:11
      await this.#auditOutcomeSwallowing(
        actor,
        contract,
        params,
        AUDIT_REASON_CODES.UPSTREAM_UNAVAILABLE,
        traceId,
        started,
        "failed",
      );
      this.#log("idempotency.complete_failed", auditFailureReason(cause), traceId, {
        capability: contract.capabilityId,
      });
      throw new UpstreamUnavailable(
        "结果未知：能力已执行，但收尾记录没有写成功，需人工核对后再决定是否重试",
        { details: { executed: true, trace_id: traceId }, cause },
      );
    }

    if (!finalized) {
      // C-2：影响 0 行——记录已不是"本次占位且 in_progress"。
      // 不改写记录，只记一条日志。这一次的执行确实发生了，所以照常返回结果，
      // 但要让运维看见"收尾没生效"。
      this.#log("idempotency.stale_finalize", "complete_no_match", traceId, {
        capability: contract.capabilityId,
      });
    }

    // EXIT:12
    await this.#auditOutcomeOrFail(
      actor,
      contract,
      params,
      AUDIT_REASON_CODES.OK,
      traceId,
      started,
      "succeeded",
    );
    return this.#succeeded(contract, payload, traceId);
  }

  /** 尽力把记录标成 uncertain。失败只记日志：这时候已经没有更好的选择了。 */
  async #markUncertainBestEffort(scope: IdempotencyScope, traceId: string): Promise<void> {
    try {
      if (!(await this.idempotencyStore.markUncertain(scope, traceId))) {
        this.#log("idempotency.stale_finalize", "mark_uncertain_no_match", traceId, {
          capability: scope.capabilityId,
        });
      }
    } catch (cause) {
      this.#log("idempotency.mark_uncertain_failed", auditFailureReason(cause), traceId, {
        capability: scope.capabilityId,
      });
    }
  }

  /** 尽力撤销占位。匹配不上或抛错都只记日志，不改变已经决定的错误。 */
  async #releaseBestEffort(
    scope: IdempotencyScope,
    traceId: string,
    capabilityId: string,
  ): Promise<void> {
    try {
      if (!(await this.idempotencyStore.release(scope, traceId))) {
        this.#log("idempotency.stale_finalize", "release_no_match", traceId, {
          capability: capabilityId,
        });
      }
    } catch (cause) {
      this.#log("idempotency.release_failed", auditFailureReason(cause), traceId, {
        capability: capabilityId,
      });
    }
  }

  /**
   * 占位，遇到"冲突但记录已被释放"时重试（§16.4 / S-2）。
   *
   * 竞态：A 的 INSERT 冲突之后、A 读到记录之前，占位者 B 恰好 release 了
   * （B 遇到业务拒绝或 attempt 审计失败）。这不是错误状态，只是刚好错开，
   * 重新 claim 几乎一定成功。原来这里直接抛 UpstreamUnavailable，文案还写着
   * "幂等记录写入失败"，会误导运维去查数据库。
   *
   * 重试上限 3 次（首试 + 3 次重试，共 4 次尝试）：再失败就说明不是偶发竞态，
   * 应当拒绝而不是继续转圈。
   */
  async #claimWithRetry(
    input: Parameters<IdempotencyStore["claim"]>[0],
    context: {
      actor: Actor;
      contract: CapabilityContract;
      params: Readonly<Record<string, unknown>>;
      traceId: string;
      started: number;
    },
  ): Promise<ClaimResult> {
    let lastCause: unknown;
    for (let attempt = 0; attempt <= CLAIM_RETRY_LIMIT; attempt += 1) {
      try {
        return await this.idempotencyStore.claim(input);
      } catch (cause) {
        // S-2（§17）：**只**对"冲突且记录已被释放"这个竞态重试。
        // 连接失败、语句超时、权限问题都是真故障，重试只会把一次故障放大成
        // 四次尝试；直接 fail-closed。
        if (!(cause instanceof ClaimRaceError)) {
          // EXIT:13
          await this.#auditDeny(
            context.actor,
            context.contract,
            context.params,
            AUDIT_REASON_CODES.UPSTREAM_UNAVAILABLE,
            context.traceId,
            context.started,
          );
          throw new UpstreamUnavailable(
            `幂等占位失败，已拒绝执行：${cause instanceof Error ? cause.constructor.name : "unknown"}`,
            { details: { retryable: false }, cause },
          );
        }

        lastCause = cause;
        if (attempt < CLAIM_RETRY_LIMIT) {
          this.#log("idempotency.claim_retry", "conflict_or_released", context.traceId, {
            capability: context.contract.capabilityId,
            attempt: attempt + 1,
          });
          // 让出事件循环：与竞态方错开时间片，不必真的 sleep
          await new Promise<void>((resolve) => {
            setImmediate(resolve);
          });
        }
      }
    }

    // 重试仍失败才拒绝：拿不到"至多一次"的保证，宁可拒绝
    // EXIT:14
    await this.#auditDeny(
      context.actor,
      context.contract,
      context.params,
      AUDIT_REASON_CODES.UPSTREAM_UNAVAILABLE,
      context.traceId,
      context.started,
    );
    throw new UpstreamUnavailable(
      `幂等占位在重试 ${String(CLAIM_RETRY_LIMIT)} 次后仍未成功，已拒绝执行；请稍后重试`,
      { details: { retryable: true, attempts: CLAIM_RETRY_LIMIT + 1 }, cause: lastCause },
    );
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
    // 16.3：库里有、但代码不认识的状态（例如未来版本加的 resolved_executed）。
    // 必须 fail-closed：既不执行适配器，也不改写记录。放在 digest 比较之前，
    // 因为未知状态下的 digest 语义不可信。
    //
    // 这里直接判"不是已知的三个"而不是只判哨兵 "unknown"：仓储层应当已经把
    // 未知值收窄成 "unknown"（parseIdempotencyState），但第三方实现未必这么做，
    // 多一层判断不会有副作用——未知就是不执行。
    if (!isKnownIdempotencyState(record.state)) {
      // EXIT:15
      await this.#auditOutcomeSwallowing(
        actor,
        contract,
        params,
        AUDIT_REASON_CODES.UPSTREAM_UNAVAILABLE,
        traceId,
        started,
        "failed",
      );
      throw new UpstreamUnavailable(
        "幂等记录处于当前版本无法识别的状态，已拒绝执行；请升级到与数据库匹配的版本",
        { details: { trace_id: record.traceId, unknown_state: true } },
      );
    }

    if (record.requestDigest !== digest) {
      // EXIT:16
      await this.#auditDeny(actor, contract, params, AUDIT_REASON_CODES.IDEMPOTENCY_CONFLICT, traceId, started);
      throw new IdempotencyConflict(
        "同一幂等键提交了不同参数，已拒绝；请使用新的幂等键发起新指令",
      );
    }

    // §16.3：人工核对结论为"已执行"。终态，重放返回 ALREADY_EXECUTED，
    // 不再调用适配器；响应没有缓存（人工核对时就明确不信任旧结果）。
    if (record.state === "resolved_executed") {
      // EXIT:17
      await this.#auditOutcomeSwallowing(
        actor,
        contract,
        params,
        AUDIT_REASON_CODES.IDEMPOTENT_REPLAY,
        traceId,
        started,
        "succeeded",
      );
      throw new AlreadyExecuted(
        "该幂等键的调用已被人工核对为「已执行」，结果没有缓存；请勿重复提交",
        { details: { executed: true, cached_result: false, trace_id: record.traceId } },
      );
    }

    if (record.state === "succeeded") {
      // EXIT:18
      await this.#auditOutcomeOrFail(
        actor,
        contract,
        params,
        AUDIT_REASON_CODES.IDEMPOTENT_REPLAY,
        traceId,
        started,
        "succeeded",
      );
      return this.#replay(contract, record, traceId);
    }

    if (record.state === "uncertain" || leaseExpired(record)) {
      if (record.state !== "uncertain") {
        // 租约过期但状态还是 in_progress：执行者可能已写完没来得及收尾。
        // 落成 uncertain，之后不再重新执行。用**记录自己的** trace 作条件：
        // 万一正主在这期间收尾成功，这次 markUncertain 会因 0 行而不生效。
        // M-2（§17）：markUncertain / get 抛出的异常也必须留痕。
        // （下面三处 #auditOutcomeSwallowing 就是新增的审计出口）
        // 原来这两个 await 直接裸奔，异常会绕过所有审计跑到调用方那里。
        let flipped: boolean;
        try {
          flipped = await this.idempotencyStore.markUncertain(record.scope, record.traceId);
        } catch (error) {
          // EXIT:19
          await this.#auditOutcomeSwallowing(
            actor,
            contract,
            params,
            AUDIT_REASON_CODES.UPSTREAM_UNAVAILABLE,
            traceId,
            started,
            "failed",
          );
          throw error;
        }
        if (!flipped) {
          this.#log("idempotency.stale_finalize", "lease_expiry_no_match", traceId, {
            capability: contract.capabilityId,
          });
          // 记录已被正主收尾：读一次当前状态，按新状态重新走分支
          let current: IdempotencyRecord | null;
          try {
            current = await this.idempotencyStore.get(record.scope);
          } catch (error) {
            // EXIT:20
            await this.#auditOutcomeSwallowing(
              actor,
              contract,
              params,
              AUDIT_REASON_CODES.UPSTREAM_UNAVAILABLE,
              traceId,
              started,
              "failed",
            );
            throw error;
          }
          if (current === null) {
            // 收尾后又被人 release 了（极罕见）：按"没抢到"拒绝，不执行第二次。
            // M-2：这个出口原来完全不写审计。
            // EXIT:21
            await this.#auditOutcomeSwallowing(
              actor,
              contract,
              params,
              AUDIT_REASON_CODES.IDEMPOTENCY_CONFLICT,
              traceId,
              started,
              "rejected",
            );
            throw new IdempotencyConflict("同一幂等键的记录状态刚刚变化，请重试", {
              details: { retryable: true },
            });
          }
          return this.#handleExisting(actor, contract, params, current, digest, traceId, started);
        }
      }
      // EXIT:22
      await this.#auditOutcomeSwallowing(
        actor,
        contract,
        params,
        AUDIT_REASON_CODES.UPSTREAM_UNAVAILABLE,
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
    // EXIT:23
    await this.#auditOutcomeSwallowing(
      actor,
      contract,
      params,
      AUDIT_REASON_CODES.IDEMPOTENCY_CONFLICT,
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
        // EXIT:24
        await this.auditor.record({
          orgId: actor.orgId,
          actorId: actor.subjectId,
          capabilityId,
          operation: "invoke",
          phase: "outcome",
          resourceId: null,
          decision: "deny",
          reasonCode: AUDIT_REASON_CODES.CAPABILITY_UNAVAILABLE,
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
    // 停用名单先于 policy：员工被停用后，哪怕组权限还在也不能放行
    const denial = this.#guard?.check(actor, contract.capabilityId) ?? null;
    if (denial !== null) {
      // EXIT:26
      await this.#auditDeny(
        actor,
        contract,
        params,
        denial.reasonCode,
        traceId,
        started,
        "rejected",
        denial.message,
      );
      throw new Forbidden(denial.message);
    }

    const decision = authorize(actor, contract, params);
    if (decision.allowed) {
      return decision;
    }
    // M-4：走 #auditDeny。审计失败要吞掉——拒绝本身是安全的，不能让
    // "记不下来"把 Forbidden 变成一个 500，也不能让审计库的错误顶掉拒绝原因。
    // EXIT:25
    await this.#auditDeny(
      actor,
      contract,
      params,
      AUDIT_REASON_CODES.FORBIDDEN,
      traceId,
      started,
      "rejected",
      decision.reason,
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
    // 计时器一旦触发就记下"已超时"。不能只靠 catch 里再量一次耗时：
    // Node 的计时器可能比 performance.now() 量出来的早触发不到 1ms，此时耗时
    // 恰好 ≤ timeoutMs，超时就会被误判成适配器自己的错误（CI 在 Node 26 上实际遇到过）。
    // 用对象属性而不是 let：赋值发生在计时器回调里，TS 的控制流分析会把一个
    // 未赋值的 let 收窄成 undefined，lint 的 no-unnecessary-condition 会据此报错。
    const fired: { error: UpstreamUnavailable | undefined } = { error: undefined };

    const timeoutError = (): UpstreamUnavailable =>
      new UpstreamUnavailable(`适配器执行超过 ${String(timeoutMs)}ms 上限`, {
        details: { trace_id: context.traceId },
      });

    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = timeoutError();
        fired.error = error;
        // abort 会同步触发适配器的 abort 监听；守规矩的适配器会因此立刻 reject，
        // 而且它的 rejection 会先于下面这行被 Promise.race 看到。catch 里按
        // fired.error 统一改报超时，所以谁先到都不影响结论。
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
      // 计时器已经触发：无论适配器以什么错误结束（包括响应 abort 而 reject），
      // 结论都是"超时"。把适配器的原始错误报上去，会被当成内部错误或业务失败。
      if (fired.error !== undefined) {
        throw fired.error;
      }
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
    reasonCode: AuditReasonCode,
    traceId: string,
    started: number,
    resultStatus: AuditResultStatus,
    reasonDetail?: string,
  ): Promise<void> {
    try {
      await this.#audit(
        actor,
        contract,
        params,
        "allow",
        reasonCode,
        traceId,
        resultStatus,
        started,
        "outcome",
        reasonDetail,
      );
    } catch (cause) {
      this.#log("audit.write_failed", auditFailureReason(cause), traceId, {
        capability: contract.capabilityId,
        phase: "outcome",
      });
      throw new AuditUnavailable("审计写入失败，已扣住结果；请用同一个幂等键重试", {
        details: {
          executed: true,
          retry_with_same_key: true,
          trace_id: traceId,
        },
        cause,
      });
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
    reasonCode: AuditReasonCode,
    traceId: string,
    started: number,
    resultStatus: AuditResultStatus,
    reasonDetail?: string,
  ): Promise<void> {
    try {
      await this.#audit(
        actor,
        contract,
        params,
        "allow",
        reasonCode,
        traceId,
        resultStatus,
        started,
        "outcome",
        reasonDetail,
      );
    } catch (cause) {
      this.#log("audit.write_failed", auditFailureReason(cause), traceId, {
        capability: contract.capabilityId,
        phase: "outcome",
      });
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
    reasonCode: AuditReasonCode,
    traceId: string,
    started: number,
    resultStatus: AuditResultStatus = "rejected",
    reasonDetail?: string,
  ): Promise<void> {
    try {
      await this.#audit(
        actor,
        contract,
        params,
        "deny",
        reasonCode,
        traceId,
        resultStatus,
        started,
        "outcome",
        reasonDetail,
      );
    } catch (cause) {
      this.#log("audit.write_failed", auditFailureReason(cause), traceId, {
        capability: contract.capabilityId,
        phase: "outcome",
      });
    }
  }

  async #audit(
    actor: Actor,
    contract: CapabilityContract,
    params: Readonly<Record<string, unknown>>,
    decision: AuditDecision,
    reasonCode: AuditReasonCode,
    traceId: string,
    resultStatus: AuditResultStatus,
    started: number | null,
    phase: "attempt" | "outcome" = "outcome",
    reasonDetail?: string,
  ): Promise<void> {
    const now = new Date();
    const detail = clampReasonDetail(reasonDetail);
    await this.auditor.record({
      orgId: actor.orgId,
      actorId: actor.subjectId,
      capabilityId: contract.capabilityId,
      capabilityVersion: contract.version,
      operation: "invoke",
      phase,
      resourceId: resourceIdOf(params),
      decision,
      reasonCode,
      ...(detail === undefined ? {} : { reasonDetail: detail }),
      traceId,
      resultStatus,
      latencyMs: started === null ? 0 : Math.trunc(performance.now() - started),
      occurredAt: now,
      retentionUntil: retentionDeadline(contract.raw["audit_policy"] === undefined ? null : (contract.raw["audit_policy"] as Record<string, unknown>)["retention_days"], now),
    });
  }
}

/**
 * 审计失败的类别。
 *
 * 只取错误的构造函数名：pg 的错误文案里会带主机与用户名，不能进日志。
 */
function auditFailureReason(error: unknown): string {
  if (error instanceof Error) {
    const name = (error.constructor as { name?: string } | undefined)?.name;
    return typeof name === "string" && name !== "" ? name : "Error";
  }
  return typeof error;
}

/** 审计里 resource_id 的长度上限。 */
export const MAX_AUDIT_RESOURCE_ID_LENGTH = 128;

/**
 * 审计的资源标识。只取字符串、截到 128 字符，其他类型记 null。
 *
 * 第 10 轮复核 R10-12：policy 拒绝发生在入参校验之前，这里看到的是模型原样给的参数。
 * 原来 `String(params[key])` 会把超长字符串、数组、对象原样写进审计（M-1 只修了 reason）。
 */
export function resourceIdOf(params: Readonly<Record<string, unknown>>): string | null {
  for (const key of ["customer_id", "order_id", "region"]) {
    // Object.hasOwn：in 会命中原型链，把不属于这次调用的值记进审计
    if (Object.hasOwn(params, key)) {
      const value = params[key];
      return typeof value === "string" && value !== "" ? value.slice(0, MAX_AUDIT_RESOURCE_ID_LENGTH) : null;
    }
  }
  return null;
}
