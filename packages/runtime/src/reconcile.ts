/**
 * §16.3 / §17：uncertain 记录的人工核对（reconcile）。
 *
 * 这是**唯一**会主动改变幂等记录状态的运维动作，因此语义要严格：
 *
 *   - `list`：只列出需要人看的记录（uncertain + 租约已过期的 in_progress），
 *     且**只输出主键、trace、创建时间与 request_digest**——运维不需要、
 *     也不该看到业务参数与响应内容。
 *   - `check`：存在超过阈值的记录就以退出码 2 结束，供监控使用。
 *   - `resolve`：只能作用于 uncertain。`not-executed` 删除记录让同一个键可以
 *     重来；`executed` 改成 `resolved_executed` 并把 `expires_at` 推到 24 小时后。
 *     两种情况都要写一条 `operation='reconcile'` 的审计，
 *     **审计写不进去就整体回滚**。
 *
 * B-2（§17）：事务必须真正覆盖"改记录 + 写审计"三件事。所以
 * `withTransaction` 交给回调的是一个 `ReconcileTx`——里面的三个操作**都绑定在
 * 同一个数据库连接上**。原来的接口让回调直接调 store/audit，它们各自走
 * `pool.query` 取新连接，BEGIN/ROLLBACK 什么也围不住。
 */
import { AUDIT_REASON_CODES } from "./audit-reason.ts";
import type { AuditRecordInput } from "./audit.ts";
import type { IdempotencyRecord, IdempotencyScope } from "./idempotency-store.ts";
import { prepareOperator } from "./reconcile-operator.ts";
import type { ReconcileOperator } from "./reconcile-operator.ts";
import { randomUUID } from "node:crypto";

/** `resolved_executed` 之后保留多久（防止客户端立即重试造成重复执行）。 */
export const RESOLVED_EXECUTED_TTL_MS = 24 * 60 * 60 * 1000;

/** `check` 的默认阈值：7 天。 */
export const RECONCILE_DEFAULT_OLDER_THAN_DAYS = 7;

export {
  RECONCILE_BY_MAX_LENGTH,
  RECONCILE_BY_PATTERN,
  RECONCILE_NOTE_MAX_LENGTH,
  RECONCILE_OS_USER_MAX_LENGTH,
  buildReasonDetail,
  normalizeOsUser,
  prepareOperator,
  validateNote,
  validateOperatorId,
} from "./reconcile-operator.ts";
export type { ReconcileOperator } from "./reconcile-operator.ts";

/**
 * 事务范围的三个操作。**都在同一个连接上**执行——这是 B-2 的核心。
 */
export interface ReconcileTx {
  /** 删除一条 uncertain 记录。不是 uncertain 时返回 false。 */
  deleteUncertain(scope: IdempotencyScope): Promise<boolean>;
  /**
   * 置为 resolved_executed。
   *
   * `expires_at` 与 `locked_until` 都由**数据库的 now()** 加 24 小时算出（M-7③），
   * 不用应用主机时钟——两台机器的时钟差一秒，`locked_until` 就可能早于写入时刻。
   * `locked_until` 同时被推后是 B-1 的数据层兜底：旧代码读到这个状态会把它
   * 当成"租约未到期的 in_progress"，返回有界的 Conflict，不会递归。
   */
  markResolvedExecuted(scope: IdempotencyScope, ttlMs: number): Promise<boolean>;
  /** 写审计。**必须**用同一个连接，否则回滚围不住它。 */
  recordAudit(input: AuditRecordInput): Promise<void>;
}

/**
 * 人工核对需要的操作。
 *
 * 与 `IdempotencyStore` 分开：日常的网关路径不该能调用它们。
 */
export interface ReconcileStore {
  listNeedingAttention(options: {
    readonly orgId?: string;
    readonly olderThanDays?: number;
    readonly now?: Date;
  }): Promise<IdempotencyRecord[]>;
  /**
   * 在同一个连接、同一个事务里执行 `run`。抛错即回滚。
   *
   * 内存实现用快照回滚；Postgres 实现用 BEGIN/COMMIT/ROLLBACK，并且
   * 交给回调的 `ReconcileTx` 全部绑定在那条连接上。
   */
  withTransaction<T>(run: (tx: ReconcileTx) => Promise<T>): Promise<T>;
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
  if (
    options.olderThanDays !== undefined &&
    (!Number.isInteger(options.olderThanDays) || options.olderThanDays < 0)
  ) {
    // §17 建议：--older-than 必须是和非负整数。传 "abc" 会得到 NaN，
    // 原来的实现会一路走到数据库才报错，退出码也不是 2。
    throw new Error(
      `--older-than 必须是非负整数，收到 ${String(options.olderThanDays)}`,
    );
  }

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
  readonly scope: IdempotencyScope;
  readonly as: ResolveVerdict;
  /** 操作人（必填）：审计里的 actor 就是它。 */
  readonly by: string;
  /** 说明（必填，≤400 字符）：进 reason_detail。 */
  readonly note: string;
  /**
   * 执行 CLI 的操作系统用户（M-7①）。
   *
   * 与 `by` 分开：`by` 是"业务上认可的人"，os_user 是"实际动了这台机器的人"。
   */
  readonly osUser: string | undefined;
  /** 便于测试注入；正常运行时缺省（由 store 用数据库 now()）。 */
  readonly now?: Date;
}

export interface ResolveResult {
  readonly applied: boolean;
  readonly reason: "resolved" | "not_uncertain";
  readonly operator: ReconcileOperator;
}

/**
 * 执行一次人工核对。
 *
 * 顺序：先校验入参（不碰数据库）→ 在一个事务里改记录 + 写审计。
 * 任一步失败都抛错，由 `withTransaction` 回滚整个事务。
 *
 * **审计写在状态变更之后**是有意的：如果记录已经不是 uncertain，我们不该写一条
 * "已核对"的审计。
 */
export async function reconcileResolve(options: ResolveOptions): Promise<ResolveResult> {
  const { operator, reasonDetail } = prepareOperator({
    by: options.by,
    note: options.note,
    osUser: options.osUser,
  });

  const reasonCode =
    options.as === "not-executed"
      ? AUDIT_REASON_CODES.MANUAL_RESOLVE_NOT_EXECUTED
      : AUDIT_REASON_CODES.MANUAL_RESOLVE_EXECUTED;

  return options.store.withTransaction(async (tx) => {
    const applied =
      options.as === "not-executed"
        ? await tx.deleteUncertain(options.scope)
        : await tx.markResolvedExecuted(options.scope, RESOLVED_EXECUTED_TTL_MS);

    if (!applied) {
      // 只能对 uncertain 操作。状态可能在 list 与 resolve 之间被别人改过。
      return { applied: false, reason: "not_uncertain", operator } as const;
    }

    await tx.recordAudit({
      orgId: options.scope.orgId,
      actorId: operator.by,
      capabilityId: options.scope.capabilityId,
      operation: "reconcile",
      phase: "outcome",
      resourceId: null,
      decision: "allow",
      reasonCode,
      reasonDetail,
      // §17 建议：不要再拼时间戳做 trace，用完整的随机 uuid
      traceId: `trc_reconcile_${randomUUID()}`,
      resultStatus: "succeeded",
      latencyMs: 0,
      ...(options.now === undefined ? {} : { occurredAt: options.now }),
    });

    return { applied: true, reason: "resolved", operator } as const;
  });
}
