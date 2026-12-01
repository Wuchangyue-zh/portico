/**
 * §16.3：uncertain 记录的人工核对（reconcile）。
 *
 * 这是**唯一**会主动改变幂等记录状态的运维动作，因此语义要严格：
 *
 *   - `list`：只列出需要人看的记录（uncertain + 租约已过期的 in_progress），
 *     且**只输出主键、trace、创建时间与 request_digest**——运维不需要、
 *     也不该看到业务参数与响应内容。
 *   - `check`：存在超过阈值的记录就以退出码 2 结束，供监控使用。
 *   - `resolve`：只能作用于 uncertain。`not-executed` 删除记录让同一个键可以
 *     重来；`executed` 改成 `resolved_executed` 并把 `expires_at` 推后 24 小时，
 *     重放时返回 `ALREADY_EXECUTED`。两种情况都要写一条 `operation='reconcile'`
 *     的审计，**审计写不进去就整体回滚**。
 *   - 不设自动清理上限：自动删掉未处理的 uncertain 会让同一个键可能被再执行
 *     一次，那正是这套机制要防的事。改用 `check` 告警。
 */
import { AUDIT_REASON_CODES, ValidationError } from "./index.ts";
import type { AuditSink } from "./audit.ts";
import type { IdempotencyRecord, IdempotencyScope } from "./idempotency-store.ts";

/** `resolved_executed` 之后保留多久（防止客户端立即重试造成重复执行）。 */
export const RESOLVED_EXECUTED_TTL_MS = 24 * 60 * 60 * 1000;

/** `check` 的默认阈值：7 天。 */
export const RECONCILE_DEFAULT_OLDER_THAN_DAYS = 7;

/** `note` 的最大长度，与数据库的 `reason_detail` CHECK 一致。 */
export const RECONCILE_NOTE_MAX_LENGTH = 500;

/**
 * 人工核对需要的两步原子操作。
 *
 * 与 `IdempotencyStore` 分开：日常的网关路径不该能调用它们。
 * 内存实现与 Postgres 实现各自提供；Postgres 版会在同一个事务里连审计一起写。
 */
export interface ReconcileStore {
  listNeedingAttention(options: {
    readonly orgId?: string;
    readonly olderThanDays?: number;
    readonly now?: Date;
  }): Promise<IdempotencyRecord[]>;
  /**
   * 在同一个事务里执行 `run`。抛错即回滚。
   *
   * 为什么事务能力挂在 store 上而不是抽一个通用接口：只有这里需要"改记录 +
   * 写审计"的原子性，而内存实现与 Postgres 实现的回滚手段完全不同
   * （快照 vs BEGIN/ROLLBACK）。
   */
  withTransaction<T>(run: () => Promise<T>): Promise<T>;
  /** 删除一条 uncertain 记录。不是 uncertain 时返回 false。 */
  deleteUncertain(scope: IdempotencyScope): Promise<boolean>;
  /** 置为 resolved_executed 并把 expires_at 推到 now + ttlMs。不是 uncertain 时返回 false。 */
  markResolvedExecuted(scope: IdempotencyScope, ttlMs: number): Promise<boolean>;
}

/** `list` 的输出形状：只有标识与时间，没有业务内容。 */
export interface ReconcileRow {
  readonly orgId: string;
  readonly actorId: string;
  readonly capabilityId: string;
  readonly idempotencyKey: string;
  readonly traceId: string;
  readonly createdAt: string;
  readonly requestDigest: string;
}

/**
 * 列出需要人工核对的记录。
 *
 * `olderThanDays` 只看 `created_at`：一条 5 分钟前刚变成 uncertain 的记录
 * 还不该惊动任何人。
 */
export async function reconcileList(
  store: Pick<ReconcileStore, "listNeedingAttention">,
  options: { readonly orgId?: string; readonly olderThanDays?: number; readonly now?: Date } = {},
): Promise<ReconcileRow[]> {
  const records = await store.listNeedingAttention(options);
  return records.map((record) => ({
    orgId: record.scope.orgId,
    actorId: record.scope.actorId,
    capabilityId: record.scope.capabilityId,
    idempotencyKey: record.scope.idempotencyKey,
    traceId: record.traceId,
    createdAt: record.createdAt.toISOString(),
    requestDigest: record.requestDigest,
  }));
}

export type ResolveVerdict = "executed" | "not-executed";

export interface ResolveOptions {
  readonly store: ReconcileStore;
  readonly audit: AuditSink;
  readonly scope: IdempotencyScope;
  readonly as: ResolveVerdict;
  /** 操作人（必填）：审计里的 actor 就是它。 */
  readonly by: string;
  /** 说明（必填，≤500 字符）：进 reason_detail。 */
  readonly note: string;
  /** 便于测试注入；正常运行时缺省。 */
  readonly now?: Date;
}

export interface ResolveResult {
  readonly applied: boolean;
  readonly reason: "resolved" | "not_uncertain";
}

/**
 * 执行一次人工核对。
 *
 * 顺序：先校验入参 → 改记录 → 写审计。任一步失败都抛错，由调用方（PG 实现）
 * 回滚整个事务。**审计写在状态变更之后**是有意的：如果记录已经不是 uncertain，
 * 我们不该写一条"已核对"的审计。
 */
export async function reconcileResolve(options: ResolveOptions): Promise<ResolveResult> {
  const operator = options.by.trim();
  const note = options.note.trim();

  if (operator === "") {
    throw new ValidationError("resolve 需要 --by <操作人>：审计里要记下是谁做的核对");
  }
  if (note === "") {
    throw new ValidationError("resolve 需要 --note <说明>：人工结论必须留下依据");
  }
  if (note.length > RECONCILE_NOTE_MAX_LENGTH) {
    throw new ValidationError(
      `resolve 的 --note 最长为 ${String(RECONCILE_NOTE_MAX_LENGTH)} 字符，当前 ${String(note.length)}`,
    );
  }

  const reasonCode =
    options.as === "not-executed"
      ? AUDIT_REASON_CODES.MANUAL_RESOLVE_NOT_EXECUTED
      : AUDIT_REASON_CODES.MANUAL_RESOLVE_EXECUTED;

  // 改记录与写审计必须在同一个事务里：审计写失败就整体回滚，
  // 记录回到 uncertain，绝不出现"已经核对但没留痕"的状态。
  return options.store.withTransaction(async () => {
    const applied =
      options.as === "not-executed"
        ? await options.store.deleteUncertain(options.scope)
        : await options.store.markResolvedExecuted(options.scope, RESOLVED_EXECUTED_TTL_MS);

    if (!applied) {
      // 只能对 uncertain 操作。状态可能在 list 与 resolve 之间被别人改过。
      return { applied: false, reason: "not_uncertain" } as const;
    }

    await options.audit.record({
      orgId: options.scope.orgId,
      actorId: operator,
      capabilityId: options.scope.capabilityId,
      operation: "reconcile",
      phase: "outcome",
      resourceId: null,
      decision: "allow",
      reasonCode,
      reasonDetail: `${note}（操作人 ${operator}，幂等键 ${options.scope.idempotencyKey}）`,
      traceId: `trc_reconcile_${Date.now().toString(36)}`,
      resultStatus: "succeeded",
      latencyMs: 0,
      ...(options.now === undefined ? {} : { occurredAt: options.now }),
    });

    return { applied: true, reason: "resolved" } as const;
  });
}
