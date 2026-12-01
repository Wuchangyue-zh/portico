import { randomUUID } from "node:crypto";

import { clampReasonDetail } from "./audit-reason.ts";

/**
 * 审计的接口与内存实现。
 *
 * 为什么要有接口：审计最终要落进数据库（见 docs/Portico-持久化设计-2026-11-30.md），
 * 但单元测试与单机演示不需要数据库。网关只依赖 `AuditSink`，实现可以换。
 *
 * 两条硬性语义（设计 §5）：
 *   1. **写审计失败必须往上抛**。调用方据此决定"不返回数据"（fail-closed）。
 *      `record` 只在真正写成功时 resolve，任何失败都 reject。
 *   2. **审计只能追加**。接口里没有 update/delete；清理走保留期字段与
 *      `purge_expired()`（见 store-postgres 的迁移脚本）。
 *
 * 时间字段：对外统一 RFC 3339 UTC 字符串（`Date.toISOString()`，D-16）。
 * 库里存 `timestamptz`，读出时由实现转成字符串，网关与测试只看到字符串。
 */

/** 写操作记两条：执行前的 attempt 与执行后的 outcome。只读操作只记 outcome。 */
export type AuditPhase = "attempt" | "outcome";

export type AuditDecision = "allow" | "deny";

export type AuditResultStatus = "pending" | "succeeded" | "failed" | "rejected";

/** 一条已落库（或已进内存）的审计事件。字段与设计 §4 的表一一对应。 */
export class AuditEvent {
  readonly eventId: string;
  readonly occurredAt: string;
  readonly orgId: string;
  readonly actorId: string;
  readonly capabilityId: string;
  readonly capabilityVersion: string | null;
  readonly operation: string;
  readonly phase: AuditPhase;
  readonly resourceId: string | null;
  readonly decision: AuditDecision;
  /** 【已废弃】= reasonDetail ?? reasonCode，为兼容旧读方保留到下一个大版本。 */
  readonly reason: string;
  /** 机器可读的原因码，取值见 AUDIT_REASON_CODES。 */
  readonly reasonCode: string | null;
  /** 供人读的原因说明（不放原始入参，最长 500 字符）。 */
  readonly reasonDetail: string | null;
  readonly traceId: string;
  readonly resultStatus: AuditResultStatus;
  readonly latencyMs: number;
  /** 按契约 audit_policy.retention_days 算出的保留截止时间；null 表示沿用组织策略。 */
  readonly retentionUntil: string | null;

  constructor(init: {
    readonly eventId: string;
    readonly occurredAt: string;
    readonly orgId: string;
    readonly actorId: string;
    readonly capabilityId: string;
    readonly capabilityVersion: string | null;
    readonly operation: string;
    readonly phase: AuditPhase;
    readonly resourceId: string | null;
    readonly decision: AuditDecision;
    readonly reason: string;
    readonly reasonCode: string | null;
    readonly reasonDetail: string | null;
    readonly traceId: string;
    readonly resultStatus: AuditResultStatus;
    readonly latencyMs: number;
    readonly retentionUntil: string | null;
  }) {
    this.eventId = init.eventId;
    this.occurredAt = init.occurredAt;
    this.orgId = init.orgId;
    this.actorId = init.actorId;
    this.capabilityId = init.capabilityId;
    this.capabilityVersion = init.capabilityVersion;
    this.operation = init.operation;
    this.phase = init.phase;
    this.resourceId = init.resourceId;
    this.decision = init.decision;
    this.reason = init.reason;
    this.reasonCode = init.reasonCode;
    this.reasonDetail = init.reasonDetail;
    this.traceId = init.traceId;
    this.resultStatus = init.resultStatus;
    this.latencyMs = init.latencyMs;
    this.retentionUntil = init.retentionUntil;
  }
}

/** 写入时允许缺省的字段：事件 ID、发生时间、耗时与保留期都可以由实现补默认值。 */
export interface AuditRecordInput {
  readonly orgId: string;
  readonly actorId: string;
  readonly capabilityId: string;
  readonly capabilityVersion?: string | null;
  readonly operation: string;
  readonly phase: AuditPhase;
  readonly resourceId?: string | null;
  readonly decision: AuditDecision;
  /**
   * 机器可读的原因码（必填）。取值必须在 AUDIT_REASON_CODES 里——
   * 有一条测试遍历网关的所有出口来守住这一点。
   */
  readonly reasonCode: string;
  /** 供人读的说明，可选；超长会被截断到 500 字符。 */
  readonly reasonDetail?: string;
  /**
   * 已废弃的 `reason` 列。不传时由实现写成 `reasonDetail ?? reasonCode`，
   * 保持 NOT NULL 与旧读方的兼容。
   */
  readonly reason?: string;
  readonly traceId: string;
  readonly resultStatus: AuditResultStatus;
  readonly latencyMs?: number;
  readonly occurredAt?: Date;
  readonly retentionUntil?: Date | null;
}

export interface AuditQuery {
  readonly orgId?: string;
  readonly actorId?: string;
  readonly traceId?: string;
  readonly decision?: AuditDecision;
  readonly limit?: number;
}

/**
 * 审计落点。**写失败必须 reject**——上层据此决定是否继续返回数据。
 */
export interface AuditSink {
  record(input: AuditRecordInput): Promise<AuditEvent>;
  findByTrace(traceId: string): Promise<AuditEvent[]>;
  list(query?: AuditQuery): Promise<AuditEvent[]>;
}

/**
 * 审计事件 ID。
 *
 * 用完整的 `randomUUID()`，不用"时间戳 + 几个随机字符"：
 * `event_id` 是 `audit_events` 的**主键**，旧写法在同一毫秒内只有约 45 万种
 * 取值，并发写审计时碰撞会让 INSERT 失败，而审计 fail-closed 又会把正常请求
 * 拒掉（§15 第 1 条 / S-8）。uuid v4 有 122 位随机，碰撞概率可忽略。
 */
export function newAuditEventId(): string {
  return `evt_${randomUUID()}`;
}

/** 内存审计：单元测试与没有数据库的单机演示用。进程退出即丢失（P1）。 */
export class MemoryAuditSink implements AuditSink {
  readonly events: AuditEvent[] = [];

  // eslint-disable-next-line @typescript-eslint/require-await -- 接口要求 Promise，内存实现本身没有可等待的
  async record(input: AuditRecordInput): Promise<AuditEvent> {
    const event = new AuditEvent({
      eventId: newAuditEventId(),
      occurredAt: (input.occurredAt ?? new Date()).toISOString(),
      orgId: input.orgId,
      actorId: input.actorId,
      capabilityId: input.capabilityId,
      capabilityVersion: input.capabilityVersion ?? null,
      operation: input.operation,
      phase: input.phase,
      resourceId: input.resourceId ?? null,
      decision: input.decision,
      reason: input.reason ?? clampReasonDetail(input.reasonDetail) ?? input.reasonCode,
      reasonCode: input.reasonCode,
      reasonDetail: clampReasonDetail(input.reasonDetail) ?? null,
      traceId: input.traceId,
      resultStatus: input.resultStatus,
      latencyMs: input.latencyMs ?? 0,
      retentionUntil: (input.retentionUntil ?? null)?.toISOString() ?? null,
    });
    this.events.push(event);
    return event;
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- 同上
  async findByTrace(traceId: string): Promise<AuditEvent[]> {
    return this.events.filter((event) => event.traceId === traceId);
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- 同上
  async list(query: AuditQuery = {}): Promise<AuditEvent[]> {
    const matched = this.events.filter((event) => {
      if (query.orgId !== undefined && event.orgId !== query.orgId) {
        return false;
      }
      if (query.actorId !== undefined && event.actorId !== query.actorId) {
        return false;
      }
      if (query.traceId !== undefined && event.traceId !== query.traceId) {
        return false;
      }
      if (query.decision !== undefined && event.decision !== query.decision) {
        return false;
      }
      return true;
    });
    return query.limit === undefined ? matched : matched.slice(0, query.limit);
  }

  /** 同步便利方法：内存实现的测试读起来更直接。不属于 AuditSink 接口。 */
  denials(): AuditEvent[] {
    return this.events.filter((event) => event.decision === "deny");
  }
}

/** 兼容名：早先网关里就叫 Auditor。保留这个别名，调用方不用全部改名。 */
export class Auditor extends MemoryAuditSink {}

/**
 * 从任意 AuditSink 取内存事件列表。
 *
 * 只应在测试与演示里用：Postgres 实现没有"全量数组"这种东西，
 * 需要按 trace 或条件查询（`findByTrace` / `list`）。
 */
export function memoryEvents(sink: AuditSink): readonly AuditEvent[] {
  if (sink instanceof MemoryAuditSink) {
    return sink.events;
  }
  throw new Error("该 AuditSink 不是内存实现，请改用 findByTrace / list");
}

/**
 * 按契约的 `audit_policy.retention_days` 算保留截止时间。
 *
 * `retention_days` 缺失或为 null 时返回 null，表示"沿用组织策略"（设计 §4）。
 */
export function retentionDeadline(retentionDays: unknown, now: Date = new Date()): Date | null {
  if (typeof retentionDays !== "number" || !Number.isFinite(retentionDays) || retentionDays <= 0) {
    return null;
  }
  return new Date(now.getTime() + retentionDays * 24 * 60 * 60 * 1000);
}
