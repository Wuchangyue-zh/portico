/**
 * §16.3：人工核对（reconcile）的 Postgres 实现。
 *
 * 与日常网关路径分开：`IdempotencyStore` 里没有这些方法，运行中的服务不该能
 * 调用它们。`withTransaction` 让"改记录 + 写审计"成为一个原子动作——审计写
 * 失败时记录回到 uncertain，绝不出现"已经核对但没留痕"的状态。
 */
import type {
  IdempotencyRecord,
  IdempotencyScope,
  ReconcileStore,
  ReconcileTx,
} from "@portico/runtime";
import type { PoolClient } from "pg";

import { insertAuditRow } from "./audit.ts";

import type { StorePool } from "./pool.ts";
import { parseIdempotencyState } from "@portico/runtime";

interface Row {
  readonly org_id: string;
  readonly actor_id: string;
  readonly capability_id: string;
  readonly idempotency_key: string;
  readonly request_digest: string;
  readonly state: string;
  readonly response: unknown;
  readonly trace_id: string;
  readonly created_at: Date;
  readonly locked_until: Date;
  readonly expires_at: Date;
}

const COLUMNS = `org_id, actor_id, capability_id, idempotency_key, request_digest,
  state, response, trace_id, created_at, locked_until, expires_at`;

const WHERE_SCOPE = `org_id = $1 AND actor_id = $2 AND capability_id = $3 AND idempotency_key = $4`;

function toRecord(row: Row): IdempotencyRecord {
  return {
    scope: {
      orgId: row.org_id,
      actorId: row.actor_id,
      capabilityId: row.capability_id,
      idempotencyKey: row.idempotency_key,
    },
    requestDigest: row.request_digest,
    state: parseIdempotencyState(row.state),
    response: row.response ?? null,
    traceId: row.trace_id,
    createdAt: row.created_at,
    lockedUntil: row.locked_until,
    expiresAt: row.expires_at,
  };
}

function scopeValues(scope: IdempotencyScope): unknown[] {
  return [scope.orgId, scope.actorId, scope.capabilityId, scope.idempotencyKey];
}

export class PostgresReconcileStore implements ReconcileStore {
  readonly #pool: StorePool;

  constructor(pool: StorePool) {
    this.#pool = pool;
  }

  /**
   * B-2（§17）：改记录与写审计必须在**同一个连接、同一个事务**里。
   *
   * 交给回调的 `ReconcileTx` 三个操作全部绑定到事务连接 `client`。
   * 原来的实现让回调直接调 store/audit，它们各自 `pool.query` 取新连接，
   * BEGIN/ROLLBACK 什么也围不住——CLI 的 `max: 1` 连接池下还会自锁超时。
   */
  async withTransaction<T>(run: (tx: ReconcileTx) => Promise<T>): Promise<T> {
    return this.#pool.transaction(async (client) => {
      const tx: ReconcileTx = {
        deleteUncertain: (scope) => this.#deleteUncertain(client, scope),
        markResolvedExecuted: (scope, ttlMs) => this.#markResolvedExecuted(client, scope, ttlMs),
        // 审计也走**同一条** client：这正是 B-2 的核心
        recordAudit: async (input) => {
          await insertAuditRow(client, input);
        },
      };
      return run(tx);
    });
  }

  async listNeedingAttention(options: {
    readonly orgId?: string;
    readonly olderThanDays?: number;
    readonly now?: Date;
  }): Promise<IdempotencyRecord[]> {
    const now = options.now ?? new Date();
    const cutoff =
      options.olderThanDays === undefined
        ? null
        : new Date(now.getTime() - options.olderThanDays * 86_400_000);

    const values: unknown[] = [now];
    // 需要人看的两种：uncertain，或租约已过期的 in_progress
    const conditions: string[] = [
      "(state = 'uncertain' OR (state = 'in_progress' AND locked_until <= $1))",
    ];
    if (options.orgId !== undefined) {
      values.push(options.orgId);
      conditions.push(`org_id = $${String(values.length)}`);
    }
    if (cutoff !== null) {
      values.push(cutoff);
      conditions.push(`created_at <= $${String(values.length)}`);
    }

    const result = await this.#pool.query<Row>(
      `SELECT ${COLUMNS} FROM idempotency_records
        WHERE ${conditions.join(" AND ")}
        ORDER BY created_at`,
      values,
    );
    return result.rows.map(toRecord);
  }

  async #deleteUncertain(client: PoolClient, scope: IdempotencyScope): Promise<boolean> {
    const result = await client.query(
      `DELETE FROM idempotency_records WHERE ${WHERE_SCOPE} AND state = 'uncertain'`,
      [...scopeValues(scope)],
    );
    return result.rowCount === 1;
  }

  /**
   * M-7③ + B-1：`expires_at` 与 `locked_until` 都用**数据库的 now()** 加 24 小时。
   *
   * - 用 now() 而不是主机时钟：CLI 主机与数据库可能差一两秒。
   * - 同时推 `locked_until` 是 B-1 的数据层兜底：旧代码读到 `resolved_executed`
   *   会把它映射成 in_progress；只要 locked_until 还在未来，旧代码就会返回
   *   一个有界的 IdempotencyConflict，不会进入"租约过期 → 收尾 → 重读"的递归。
   */
  async #markResolvedExecuted(
    client: PoolClient,
    scope: IdempotencyScope,
    ttlMs: number,
  ): Promise<boolean> {
    const result = await client.query(
      `UPDATE idempotency_records
          SET state = 'resolved_executed',
              response = NULL,
              expires_at = now() + make_interval(secs => $5::double precision / 1000),
              locked_until = now() + make_interval(secs => $5::double precision / 1000)
        WHERE ${WHERE_SCOPE} AND state = 'uncertain'`,
      [...scopeValues(scope), ttlMs],
    );
    return result.rowCount === 1;
  }
}
