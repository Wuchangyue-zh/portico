/**
 * Console 的数据访问：角色、一次性登录令牌、会话、Console 操作审计、审计查询。
 *
 * - 所有时间都由调用方传入（`now`），不用数据库的 now()：测试能注入时钟，
 *   会话过期、令牌过期都能精确验证；
 * - 审计查询**永远**带 `org_id = 会话所属组织`，不接受外部传入的组织；
 * - 只读审计：这里对 audit_events 只有 SELECT。
 */
import { randomUUID } from "node:crypto";

import type { StorePool } from "@portico/store-postgres";

import type { AuditCursor, AuditFilter } from "./filter.ts";
import { endOfDay, startOfDay } from "./filter.ts";
import { hashToken, newToken } from "./tokens.ts";

export const CONSOLE_ROLES = ["admin", "auditor", "operator"] as const;
export type ConsoleRole = (typeof CONSOLE_ROLES)[number];

export function isConsoleRole(value: unknown): value is ConsoleRole {
  return typeof value === "string" && (CONSOLE_ROLES as readonly string[]).includes(value);
}

export const LOGIN_TOKEN_TTL_MS = 5 * 60_000;
export const SESSION_IDLE_MS = 30 * 60_000;
export const SESSION_ABSOLUTE_MS = 8 * 60 * 60_000;
/** 会话最后活跃时间最多每分钟写一次，避免每个请求都写库。 */
const SESSION_TOUCH_INTERVAL_MS = 60_000;

export const AUDIT_PAGE_SIZE = 50;
export const AUDIT_EXPORT_MAX_ROWS = 10_000;

export interface Session {
  readonly orgId: string;
  readonly subjectId: string;
  readonly csrfTokenHash: string;
  readonly expiresAt: Date;
}

export interface NewSession {
  readonly sessionId: string;
  readonly csrfToken: string;
  readonly expiresAt: Date;
}

export interface AdminEventInput {
  readonly orgId: string;
  readonly adminSubjectId: string;
  readonly action: string;
  readonly target?: string | null;
  readonly detail?: Readonly<Record<string, unknown>>;
}

export interface ConsumerStatus {
  readonly revision: number;
  /** 当前版本的快照写入至今多少秒；没有快照（例如手工改库）时为 null。 */
  readonly revisionAgeSeconds: number | null;
  readonly consumers: readonly {
    readonly consumer: string;
    readonly instance: string;
    readonly revision: number;
    readonly ageSeconds: number;
  }[];
}

export interface AdminEventRow {
  readonly eventId: string;
  readonly occurredAt: Date;
  readonly adminSubjectId: string;
  readonly action: string;
  readonly target: string | null;
  readonly detail: Readonly<Record<string, unknown>>;
}

export interface AuditRow {
  readonly eventId: string;
  readonly occurredAt: Date;
  /** 原样的 occurred_at 文本（保留微秒），只用于游标。 */
  readonly occurredKey: string;
  readonly actorId: string;
  readonly capabilityId: string;
  readonly capabilityVersion: string | null;
  readonly operation: string;
  readonly phase: string;
  readonly resourceId: string | null;
  readonly decision: string;
  readonly reasonCode: string | null;
  readonly reasonDetail: string | null;
  readonly reason: string;
  readonly traceId: string;
  readonly resultStatus: string;
  readonly latencyMs: number;
  readonly retentionUntil: Date | null;
}

export interface AuditPage {
  readonly rows: readonly AuditRow[];
  readonly next: AuditCursor | null;
}

interface AuditDbRow {
  event_id: string;
  occurred_at: Date;
  occurred_key: string;
  actor_id: string;
  capability_id: string;
  capability_version: string | null;
  operation: string;
  phase: string;
  resource_id: string | null;
  decision: string;
  reason_code: string | null;
  reason_detail: string | null;
  reason: string;
  trace_id: string;
  result_status: string;
  latency_ms: number;
  retention_until: Date | null;
}

const AUDIT_COLUMNS = `event_id, occurred_at, occurred_at::text AS occurred_key, actor_id, capability_id,
  capability_version, operation, phase, resource_id, decision, reason_code, reason_detail, reason,
  trace_id, result_status, latency_ms, retention_until`;

function toAuditRow(row: AuditDbRow): AuditRow {
  return {
    eventId: row.event_id,
    occurredAt: row.occurred_at,
    occurredKey: row.occurred_key,
    actorId: row.actor_id,
    capabilityId: row.capability_id,
    capabilityVersion: row.capability_version,
    operation: row.operation,
    phase: row.phase,
    resourceId: row.resource_id,
    decision: row.decision,
    reasonCode: row.reason_code,
    reasonDetail: row.reason_detail,
    reason: row.reason,
    traceId: row.trace_id,
    resultStatus: row.result_status,
    latencyMs: row.latency_ms,
    retentionUntil: row.retention_until,
  };
}

/** 查询条件 → WHERE 子句与参数。org_id 永远是第一个条件。 */
function auditWhere(orgId: string, filter: AuditFilter): { where: string; values: unknown[] } {
  const values: unknown[] = [orgId];
  const conditions = ["org_id = $1"];
  const add = (sql: string, value: unknown): void => {
    values.push(value);
    conditions.push(sql.replace("?", `$${String(values.length)}`));
  };
  if (filter.from !== undefined) {
    add("occurred_at >= ?", startOfDay(filter.from));
  }
  if (filter.to !== undefined) {
    add("occurred_at < ?", endOfDay(filter.to));
  }
  if (filter.actor !== undefined) {
    add("actor_id = ?", filter.actor);
  }
  if (filter.capability !== undefined) {
    add("capability_id = ?", filter.capability);
  }
  if (filter.decision !== undefined) {
    add("decision = ?", filter.decision);
  }
  if (filter.result !== undefined) {
    add("result_status = ?", filter.result);
  }
  if (filter.reasonCode !== undefined) {
    add("reason_code = ?", filter.reasonCode);
  }
  if (filter.trace !== undefined) {
    add("trace_id = ?", filter.trace);
  }
  return { where: conditions.join(" AND "), values };
}

export class ConsoleStore {
  readonly #pool: StorePool;

  constructor(pool: StorePool) {
    this.#pool = pool;
  }

  /** 策略的读写（policy-admin.ts）用同一个连接池。 */
  get pool(): StorePool {
    return this.#pool;
  }

  // ---- 角色 ----

  async rolesOf(orgId: string, subjectId: string): Promise<ConsoleRole[]> {
    const result = await this.#pool.query<{ role: string }>(
      "SELECT role FROM console_roles WHERE org_id = $1 AND subject_id = $2 ORDER BY role",
      [orgId, subjectId],
    );
    return result.rows.map((row) => row.role).filter(isConsoleRole);
  }

  /** 授予角色，并在同一事务里写 Console 操作审计。已有则返回 false，不重复记。 */
  async grantRole(orgId: string, subjectId: string, role: ConsoleRole, grantedBy: string, now: Date): Promise<boolean> {
    return this.#pool.transaction(async (client) => {
      const result = await client.query(
        `INSERT INTO console_roles (org_id, subject_id, role, granted_at, granted_by)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
        [orgId, subjectId, role, now, grantedBy],
      );
      const inserted = (result.rowCount ?? 0) > 0;
      if (inserted) {
        await insertAdminEvent(client, now, {
          orgId,
          adminSubjectId: grantedBy,
          action: "console.role_grant",
          target: subjectId,
          detail: { role },
        });
      }
      return inserted;
    });
  }

  /** 撤销角色，同时让这个人的所有会话失效。 */
  async revokeRole(orgId: string, subjectId: string, role: ConsoleRole, revokedBy: string, now: Date): Promise<boolean> {
    return this.#pool.transaction(async (client) => {
      const result = await client.query(
        "DELETE FROM console_roles WHERE org_id = $1 AND subject_id = $2 AND role = $3",
        [orgId, subjectId, role],
      );
      const removed = (result.rowCount ?? 0) > 0;
      if (removed) {
        await client.query("DELETE FROM console_sessions WHERE org_id = $1 AND subject_id = $2", [orgId, subjectId]);
        await insertAdminEvent(client, now, {
          orgId,
          adminSubjectId: revokedBy,
          action: "console.role_revoke",
          target: subjectId,
          detail: { role },
        });
      }
      return removed;
    });
  }

  // ---- 一次性登录令牌 ----

  /** 返回令牌原文。原文只在这里出现一次，库里只有哈希。 */
  async createLoginToken(orgId: string, subjectId: string, createdBy: string, now: Date): Promise<string> {
    const token = newToken();
    const expiresAt = new Date(now.getTime() + LOGIN_TOKEN_TTL_MS);
    await this.#pool.transaction(async (client) => {
      await client.query(
        `INSERT INTO console_login_tokens (token_hash, org_id, subject_id, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [hashToken(token), orgId, subjectId, now, expiresAt],
      );
      // 顺手清掉过期一天以上的旧令牌
      await client.query("DELETE FROM console_login_tokens WHERE expires_at < $1", [
        new Date(now.getTime() - 86_400_000),
      ]);
      await insertAdminEvent(client, now, {
        orgId,
        adminSubjectId: createdBy,
        action: "console.login_link_create",
        target: subjectId,
        detail: { expires_at: expiresAt.toISOString() },
      });
    });
    return token;
  }

  /**
   * 兑换令牌：一条 UPDATE 完成"未用过、未过期 → 标记已用"，并发兑换只有一个成功。
   * 失败（不存在、过期、用过）一律返回 null，不区分原因。
   */
  async redeemLoginToken(token: string, now: Date): Promise<{ orgId: string; subjectId: string } | null> {
    const result = await this.#pool.query<{ org_id: string; subject_id: string }>(
      `UPDATE console_login_tokens SET used_at = $2
        WHERE token_hash = $1 AND used_at IS NULL AND expires_at > $2
        RETURNING org_id, subject_id`,
      [hashToken(token), now],
    );
    const row = result.rows[0];
    return row === undefined ? null : { orgId: row.org_id, subjectId: row.subject_id };
  }

  // ---- 会话 ----

  async createSession(orgId: string, subjectId: string, now: Date): Promise<NewSession> {
    const sessionId = newToken();
    const csrfToken = newToken();
    const expiresAt = new Date(now.getTime() + SESSION_ABSOLUTE_MS);
    await this.#pool.transaction(async (client) => {
      await client.query(
        `INSERT INTO console_sessions
           (session_hash, org_id, subject_id, csrf_token_hash, created_at, last_seen_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $5, $6)`,
        [hashToken(sessionId), orgId, subjectId, hashToken(csrfToken), now, expiresAt],
      );
      await client.query("DELETE FROM console_sessions WHERE expires_at < $1", [now]);
    });
    return { sessionId, csrfToken, expiresAt };
  }

  /** 有效会话：未到绝对过期时间，且 30 分钟内有过活动。顺带刷新最后活跃时间。 */
  async getSession(sessionId: string, now: Date): Promise<Session | null> {
    const hash = hashToken(sessionId);
    const idleCutoff = new Date(now.getTime() - SESSION_IDLE_MS);
    const result = await this.#pool.query<{
      org_id: string;
      subject_id: string;
      csrf_token_hash: string;
      expires_at: Date;
      last_seen_at: Date;
    }>(
      `SELECT org_id, subject_id, csrf_token_hash, expires_at, last_seen_at FROM console_sessions
        WHERE session_hash = $1 AND expires_at > $2 AND last_seen_at > $3`,
      [hash, now, idleCutoff],
    );
    const row = result.rows[0];
    if (row === undefined) {
      return null;
    }
    if (now.getTime() - row.last_seen_at.getTime() >= SESSION_TOUCH_INTERVAL_MS) {
      await this.#pool.query("UPDATE console_sessions SET last_seen_at = $2 WHERE session_hash = $1", [hash, now]);
    }
    return {
      orgId: row.org_id,
      subjectId: row.subject_id,
      csrfTokenHash: row.csrf_token_hash,
      expiresAt: row.expires_at,
    };
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.#pool.query("DELETE FROM console_sessions WHERE session_hash = $1", [hashToken(sessionId)]);
  }

  // ---- Console 操作审计 ----

  async recordAdminEvent(input: AdminEventInput, now: Date): Promise<void> {
    await insertAdminEvent(this.#pool, now, input);
  }

  /** 最近的 Console 操作记录（新的在前）。`action` 给了就只看这一种。 */
  async listAdminEvents(orgId: string, limit: number, action?: string): Promise<AdminEventRow[]> {
    const values: unknown[] = [orgId];
    let where = "org_id = $1";
    if (action !== undefined) {
      values.push(action);
      where += " AND action = $2";
    }
    values.push(limit);
    const result = await this.#pool.query<{
      event_id: string;
      occurred_at: Date;
      admin_subject_id: string;
      action: string;
      target: string | null;
      detail: unknown;
    }>(
      `SELECT event_id, occurred_at, admin_subject_id, action, target, detail FROM admin_events
        WHERE ${where} ORDER BY occurred_at DESC, event_id DESC LIMIT $${String(values.length)}`,
      values,
    );
    return result.rows.map((row) => ({
      eventId: row.event_id,
      occurredAt: row.occurred_at,
      adminSubjectId: row.admin_subject_id,
      action: row.action,
      target: row.target,
      detail: typeof row.detail === "object" && row.detail !== null ? (row.detail as Record<string, unknown>) : {},
    }));
  }

  /**
   * 策略使用方（Runtime、im-bot）的心跳，以及当前版本生效了多久（第 10 轮复核 R10-09）。
   * 时间差都在数据库里算，不受 Console 进程时钟影响。
   */
  async consumerStatus(orgId: string): Promise<ConsumerStatus> {
    const consumers = await this.#pool.query<{
      consumer: string;
      instance: string;
      revision: string;
      age_seconds: number;
    }>(
      `SELECT consumer, instance, revision::text AS revision,
              EXTRACT(EPOCH FROM (now() - seen_at))::float8 AS age_seconds
         FROM policy_consumers WHERE org_id = $1 ORDER BY consumer, instance`,
      [orgId],
    );
    const current = await this.#pool.query<{ revision: string; age_seconds: number | null }>(
      `SELECT r.revision::text AS revision,
              EXTRACT(EPOCH FROM (now() - s.created_at))::float8 AS age_seconds
         FROM policy_revisions r
         LEFT JOIN policy_snapshots s ON s.org_id = r.org_id AND s.revision = r.revision
        WHERE r.org_id = $1`,
      [orgId],
    );
    const row = current.rows[0];
    return {
      revision: row === undefined ? 0 : Number(row.revision),
      revisionAgeSeconds: row?.age_seconds ?? null,
      consumers: consumers.rows.map((consumer) => ({
        consumer: consumer.consumer,
        instance: consumer.instance,
        revision: Number(consumer.revision),
        ageSeconds: consumer.age_seconds,
      })),
    };
  }

  // ---- 审计查询（只读） ----

  async queryAudit(orgId: string, filter: AuditFilter, cursor: AuditCursor | null, limit: number): Promise<AuditPage> {
    const { where, values } = auditWhere(orgId, filter);
    let condition = where;
    if (cursor !== null) {
      values.push(cursor.occurredAt, cursor.eventId);
      const t = `$${String(values.length - 1)}`;
      const id = `$${String(values.length)}`;
      condition += ` AND (occurred_at, event_id) < (${t}::timestamptz, ${id})`;
    }
    values.push(limit + 1);
    const result = await this.#pool.query<AuditDbRow>(
      `SELECT ${AUDIT_COLUMNS} FROM audit_events WHERE ${condition}
        ORDER BY occurred_at DESC, event_id DESC LIMIT $${String(values.length)}`,
      values,
    );
    const rows = result.rows.map(toAuditRow);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const next =
      rows.length > limit && last !== undefined ? { occurredAt: last.occurredKey, eventId: last.eventId } : null;
    return { rows: page, next };
  }

  async traceEvents(orgId: string, traceId: string): Promise<AuditRow[]> {
    const result = await this.#pool.query<AuditDbRow>(
      `SELECT ${AUDIT_COLUMNS} FROM audit_events WHERE org_id = $1 AND trace_id = $2
        ORDER BY occurred_at, phase, event_id LIMIT 200`,
      [orgId, traceId],
    );
    return result.rows.map(toAuditRow);
  }
}

interface QueryTarget {
  query(text: string, values?: unknown[]): Promise<unknown>;
}

/** 用给定连接（通常是事务里的那条）写一条 Console 操作审计。 */
export async function recordAdminEventWith(target: QueryTarget, now: Date, input: AdminEventInput): Promise<void> {
  await insertAdminEvent(target, now, input);
}

async function insertAdminEvent(target: QueryTarget, now: Date, input: AdminEventInput): Promise<void> {
  await target.query(
    `INSERT INTO admin_events (event_id, occurred_at, org_id, admin_subject_id, action, target, detail, trace_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      `adm_${randomUUID().replace(/-/g, "")}`,
      now,
      input.orgId,
      input.adminSubjectId,
      input.action,
      input.target ?? null,
      JSON.stringify(input.detail ?? {}),
      `trc_${randomUUID().replace(/-/g, "")}`,
    ],
  );
}
