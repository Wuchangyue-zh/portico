/**
 * Postgres 版 AuditSink。
 *
 * 语义与 `MemoryAuditSink` 一致，但有三处只有落库才有意义：
 *   - 写入失败必须 reject（上层 fail-closed，设计 §5）；
 *   - 表上只有 INSERT/SELECT 权限，UPDATE 被触发器挡住（设计 §4）；
 *   - 时间字段存 `timestamptz`，读出时统一转成 RFC 3339 UTC 字符串（D-16）。
 */
import { AuditEvent, clampReasonDetail, newAuditEventId } from "@portico/runtime";
import type { AuditQuery, AuditRecordInput, AuditSink } from "@portico/runtime";
import type { PoolClient } from "pg";

import type { StorePool } from "./pool.ts";

/**
 * 只要能 query 的东西：`PoolClient`、`StorePool` 包装或任何等价实现。
 *
 * 单独声明而不是 `Pick<PoolClient, "query">`：pg 的 `query` 有多个重载，
 * `Pick` 只会保留最后一个，`StorePool` 的窄签名反而对不上。
 */
export interface Queryable {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- 与 pg 的重载签名对齐
  query(...args: any[]): Promise<any>;
}

interface AuditRow {
  readonly event_id: string;
  readonly occurred_at: Date;
  readonly org_id: string;
  readonly actor_id: string;
  readonly capability_id: string;
  readonly capability_version: string | null;
  readonly operation: string;
  readonly phase: string;
  readonly resource_id: string | null;
  readonly decision: string;
  readonly reason: string;
  readonly reason_code: string | null;
  readonly reason_detail: string | null;
  readonly trace_id: string;
  readonly result_status: string;
  readonly latency_ms: number;
  readonly retention_until: Date | null;
}

/** 库里的一行 → 领域对象。审计事件是只读的，所以这里可以放心地直接映射。 */
function toEvent(row: AuditRow): AuditEvent {
  // 运行时类型收窄：库里有 CHECK 约束，理论上不会越界，但读路径不该靠"理论上"
  const phase = row.phase === "attempt" ? "attempt" : "outcome";
  const decision = row.decision === "deny" ? "deny" : "allow";
  const resultStatus =
    row.result_status === "pending" ||
    row.result_status === "failed" ||
    row.result_status === "rejected"
      ? row.result_status
      : "succeeded";

  return new AuditEvent({
    eventId: row.event_id,
    occurredAt: row.occurred_at.toISOString(),
    orgId: row.org_id,
    actorId: row.actor_id,
    capabilityId: row.capability_id,
    capabilityVersion: row.capability_version,
    operation: row.operation,
    phase,
    resourceId: row.resource_id,
    decision,
    reason: row.reason,
    reasonCode: row.reason_code,
    reasonDetail: row.reason_detail,
    traceId: row.trace_id,
    resultStatus,
    latencyMs: row.latency_ms,
    retentionUntil: row.retention_until === null ? null : row.retention_until.toISOString(),
  });
}

const SELECT_COLUMNS = `event_id, occurred_at, org_id, actor_id, capability_id,
  capability_version, operation, phase, resource_id, decision, reason, reason_code,
  reason_detail, trace_id, result_status, latency_ms, retention_until`;

/**
 * 用**给定连接**写一条审计（B-2 / §17）。
 *
 * 独立成模块级函数而不是只做类方法：人工核对的 resolve 必须把"改幂等记录"
 * 与"写审计"放进同一个事务，而那时调用方手里只有一条 `PoolClient`，
 * 没有 `StorePool`。原来的实现让它走 `pool.query` 取新连接，
 * BEGIN/ROLLBACK 什么也围不住。
 */
export async function insertAuditRow(
  client: Queryable,
  input: AuditRecordInput,
): Promise<AuditEvent> {
  const occurredAt = input.occurredAt ?? new Date();
  const eventId = newAuditEventId();

  const result = (await client.query(
    `INSERT INTO audit_events (
       event_id, occurred_at, org_id, actor_id, capability_id, capability_version,
       operation, phase, resource_id, decision, reason, reason_code, reason_detail,
       trace_id, result_status, latency_ms, retention_until
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
     RETURNING ${SELECT_COLUMNS}`,
    [
      eventId,
      occurredAt,
      input.orgId,
      input.actorId,
      input.capabilityId,
      input.capabilityVersion ?? null,
      input.operation,
      input.phase,
      input.resourceId ?? null,
      input.decision,
      // reason 列保留但废弃：= reasonDetail ?? reasonCode，与内存实现一致
      input.reason ?? clampReasonDetail(input.reasonDetail) ?? input.reasonCode,
      input.reasonCode,
      clampReasonDetail(input.reasonDetail) ?? null,
      input.traceId,
      input.resultStatus,
      input.latencyMs ?? 0,
      input.retentionUntil ?? null,
    ],
  )) as { rows: AuditRow[] };

  const row = result.rows[0];
  if (row === undefined) {
    // 没有 RETURNING 行说明写入没有生效；绝不能当成功
    throw new Error("审计写入没有返回行");
  }
  return toEvent(row);
}

export class PostgresAuditSink implements AuditSink {
  /**
   * 审计事件 ID。`event_id` 是主键，必须真的唯一——旧写法只有约 4 个 base36
   * 随机字符，同一毫秒内会撞（§15 第 1 条 / S-8）。
   */
  static newEventId(): string {
    return newAuditEventId();
  }

  readonly #pool: StorePool;

  constructor(pool: StorePool) {
    this.#pool = pool;
  }

  async record(input: AuditRecordInput): Promise<AuditEvent> {
    return insertAuditRow(this.#pool, input);
  }

  /** 用调用方给的连接写审计（B-2）。事务内的写入必须走这条。 */
  async recordWith(client: PoolClient, input: AuditRecordInput): Promise<AuditEvent> {
    return insertAuditRow(client, input);
  }

  async findByTrace(traceId: string): Promise<AuditEvent[]> {
    const result = await this.#pool.query<AuditRow>(
      `SELECT ${SELECT_COLUMNS} FROM audit_events WHERE trace_id = $1 ORDER BY occurred_at, phase`,
      [traceId],
    );
    return result.rows.map(toEvent);
  }

  async list(query: AuditQuery = {}): Promise<AuditEvent[]> {
    const conditions: string[] = [];
    const values: unknown[] = [];

    if (query.orgId !== undefined) {
      values.push(query.orgId);
      conditions.push(`org_id = $${String(values.length)}`);
    }
    if (query.actorId !== undefined) {
      values.push(query.actorId);
      conditions.push(`actor_id = $${String(values.length)}`);
    }
    if (query.traceId !== undefined) {
      values.push(query.traceId);
      conditions.push(`trace_id = $${String(values.length)}`);
    }
    if (query.decision !== undefined) {
      values.push(query.decision);
      conditions.push(`decision = $${String(values.length)}`);
    }

    const where = conditions.length === 0 ? "" : `WHERE ${conditions.join(" AND ")}`;
    const limit = query.limit === undefined ? "" : ` LIMIT ${String(Math.max(0, query.limit))}`;

    const result = await this.#pool.query<AuditRow>(
      `SELECT ${SELECT_COLUMNS} FROM audit_events ${where} ORDER BY occurred_at, event_id${limit}`,
      values,
    );
    return result.rows.map(toEvent);
  }
}
