/**
 * Postgres 版 IdempotencyStore。
 *
 * 关键点（设计 §2 P5 / §5）：占位必须是原子的。两个并发的同键请求只能有一个
 * 真正拿到执行权，另一个必须看到已有记录。做法是
 *
 *     INSERT … ON CONFLICT DO NOTHING RETURNING *
 *
 * 插入成功 → `claimed`；没有返回行 → 说明别人先占了，再 SELECT 一次把记录读出来。
 * 不能先 SELECT 再 INSERT：两个请求会同时看到"不存在"，然后其中一个撞主键报错。
 */
import { ClaimRaceError, parseIdempotencyState } from "@portico/runtime";
import type {
  ClaimInput,
  ClaimResult,
  IdempotencyRecord,
  IdempotencyScope,
  IdempotencyState,
  IdempotencyStore,
} from "@portico/runtime";

import type { StorePool } from "./pool.ts";

interface IdempotencyRow {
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

function toRecord(row: IdempotencyRow): IdempotencyRecord {
  // 不认识的 state 收窄成哨兵 "unknown"，由网关 fail-closed 处理。
  // 原来这里退回 "in_progress"：那会把"库里有新状态"误当成"正在执行"，
  // 要么给出 retryable 冲突，要么在租约过期后反复重试收尾并重读（死循环）。
  const state: IdempotencyState = parseIdempotencyState(row.state);

  return {
    scope: {
      orgId: row.org_id,
      actorId: row.actor_id,
      capabilityId: row.capability_id,
      idempotencyKey: row.idempotency_key,
    },
    requestDigest: row.request_digest,
    state,
    response: row.response ?? null,
    traceId: row.trace_id,
    createdAt: row.created_at,
    lockedUntil: row.locked_until,
    expiresAt: row.expires_at,
  };
}

const WHERE_SCOPE = `org_id = $1 AND actor_id = $2 AND capability_id = $3 AND idempotency_key = $4`;

/**
 * 收尾专用条件（C-2）。
 *
 * 只有"本次占位且仍在执行"的记录才允许收尾：succeeded / uncertain 都是终态，
 * 一个持有过期快照的调用方不能把别人写好的 succeeded 覆盖成 uncertain。
 */
const WHERE_FINALIZE = `${WHERE_SCOPE} AND state = 'in_progress' AND trace_id = $5`;

function scopeValues(scope: IdempotencyScope): unknown[] {
  return [scope.orgId, scope.actorId, scope.capabilityId, scope.idempotencyKey];
}

export class PostgresIdempotencyStore implements IdempotencyStore {
  readonly #pool: StorePool;

  constructor(pool: StorePool) {
    this.#pool = pool;
  }

  async claim(input: ClaimInput): Promise<ClaimResult> {
    const now = input.now ?? new Date();
    const lockedUntil = new Date(now.getTime() + input.leaseMs);
    const expiresAt = new Date(now.getTime() + input.ttlMs);

    const inserted = await this.#pool.query<IdempotencyRow>(
      `INSERT INTO idempotency_records (
         org_id, actor_id, capability_id, idempotency_key, request_digest,
         state, response, trace_id, created_at, locked_until, expires_at
       ) VALUES ($1,$2,$3,$4,$5,'in_progress',NULL,$6,$7,$8,$9)
       ON CONFLICT (org_id, actor_id, capability_id, idempotency_key) DO NOTHING
       RETURNING ${COLUMNS}`,
      [...scopeValues(input.scope), input.requestDigest, input.traceId, now, lockedUntil, expiresAt],
    );

    const claimedRow = inserted.rows[0];
    if (claimedRow !== undefined) {
      return { kind: "claimed", record: toRecord(claimedRow) };
    }

    // 没有返回行 = 已有记录。再读一次把它取出来（中间不会被删：删除只发生在
    // release，而 release 只会由占位成功的那个请求调用）。
    const existing = await this.get(input.scope);
    if (existing === null) {
      // S-2（§17）：冲突之后读不到记录 = 占位者刚好 release 了，这是可重试的
      // 竞态，抛专用错误让网关只对这一种情况重试。
      throw new ClaimRaceError();
    }
    return { kind: "existing", record: existing };
  }

  async complete(
    scope: IdempotencyScope,
    response: unknown,
    traceId: string,
  ): Promise<boolean> {
    // $1..$4 是 scope，$5 是 trace，$6 是 response
    const result = await this.#pool.query(
      `UPDATE idempotency_records
          SET state = 'succeeded', response = $6::jsonb
        WHERE ${WHERE_FINALIZE}`,
      [...scopeValues(scope), traceId, JSON.stringify(response ?? null)],
    );
    // 影响 0 行不算错误：记录可能已经收尾过，或者是别人的占位。
    // 由网关记 idempotency.stale_finalize，绝不覆盖。
    return result.rowCount === 1;
  }

  async release(scope: IdempotencyScope, traceId: string): Promise<boolean> {
    const result = await this.#pool.query(
      `DELETE FROM idempotency_records WHERE ${WHERE_FINALIZE}`,
      [...scopeValues(scope), traceId],
    );
    return result.rowCount === 1;
  }

  async markUncertain(scope: IdempotencyScope, traceId: string): Promise<boolean> {
    const result = await this.#pool.query(
      `UPDATE idempotency_records SET state = 'uncertain', response = NULL WHERE ${WHERE_FINALIZE}`,
      [...scopeValues(scope), traceId],
    );
    return result.rowCount === 1;
  }

  async get(scope: IdempotencyScope): Promise<IdempotencyRecord | null> {
    const result = await this.#pool.query<IdempotencyRow>(
      `SELECT ${COLUMNS} FROM idempotency_records WHERE ${WHERE_SCOPE}`,
      [...scopeValues(scope)],
    );
    const row = result.rows[0];
    return row === undefined ? null : toRecord(row);
  }
}
