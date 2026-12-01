/**
 * §16.3：人工核对（reconcile）的 Postgres 实现。
 *
 * 与日常网关路径分开：`IdempotencyStore` 里没有这些方法，运行中的服务不该能
 * 调用它们。`withTransaction` 让"改记录 + 写审计"成为一个原子动作——审计写
 * 失败时记录回到 uncertain，绝不出现"已经核对但没留痕"的状态。
 */
import type { IdempotencyRecord, IdempotencyScope, ReconcileStore } from "@portico/runtime";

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

  async withTransaction<T>(run: () => Promise<T>): Promise<T> {
    return this.#pool.transaction(() => run());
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

  async deleteUncertain(scope: IdempotencyScope): Promise<boolean> {
    const result = await this.#pool.query(
      `DELETE FROM idempotency_records WHERE ${WHERE_SCOPE} AND state = 'uncertain'`,
      [...scopeValues(scope)],
    );
    return result.rowCount === 1;
  }

  async markResolvedExecuted(scope: IdempotencyScope, ttlMs: number): Promise<boolean> {
    const expiresAt = new Date(Date.now() + ttlMs);
    const result = await this.#pool.query(
      `UPDATE idempotency_records
          SET state = 'resolved_executed', response = NULL, expires_at = $5
        WHERE ${WHERE_SCOPE} AND state = 'uncertain'`,
      [...scopeValues(scope), expiresAt],
    );
    return result.rowCount === 1;
  }
}
