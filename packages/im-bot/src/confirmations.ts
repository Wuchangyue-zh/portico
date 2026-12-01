/**
 * 待确认的写操作（认证设计 §10.6）。
 *
 * - 一张卡片对应一个待确认操作，用卡片的 task_id 当键；
 * - **只有发起人本人点的确认才算数**：点击事件里的发送人取自解密后的内层 XML，
 *   与发起时的平台账号逐字比较；
 * - 10 分钟后失效；领取一次就作废，重复点击不会执行第二次；
 * - 幂等键由 task_id 派生：即使"领取"之后、执行完成之前进程崩了再被重放，
 *   Portico 也只会执行一次；
 * - 只存在内存里：重启后所有待确认操作作废，员工需要重新发起（宁可多问一次，也不误执行）。
 */
import type { SourcePlatform } from "./assertion-signer.ts";
import type { PendingWrite } from "./agent.ts";

export const CONFIRMATION_TTL_MS = 10 * 60_000;
export const MAX_PENDING_CONFIRMATIONS = 10_000;

export interface PendingConfirmation {
  readonly taskId: string;
  readonly platform: SourcePlatform;
  readonly platformUserId: string;
  /** 发起时的工号：确认时重新查目录，工号变了就拒绝。 */
  readonly subjectId: string;
  readonly write: PendingWrite;
  readonly expiresAt: number;
}

export type ClaimResult =
  | { readonly ok: true; readonly confirmation: PendingConfirmation }
  | { readonly ok: false; readonly reason: "not_found" | "expired" | "not_owner" };

export class ConfirmationStoreFullError extends Error {
  constructor() {
    super("待确认操作太多");
    this.name = "ConfirmationStoreFullError";
  }
}

/** task_id → 幂等键。 */
export function idempotencyKeyForCard(taskId: string): string {
  return `card:${taskId}`;
}

export class ConfirmationStore {
  readonly #ttlMs: number;
  readonly #maxEntries: number;
  readonly #entries = new Map<string, PendingConfirmation>();

  constructor(options: { readonly ttlMs?: number; readonly maxEntries?: number } = {}) {
    this.#ttlMs = options.ttlMs ?? CONFIRMATION_TTL_MS;
    this.#maxEntries = options.maxEntries ?? MAX_PENDING_CONFIRMATIONS;
  }

  get size(): number {
    return this.#entries.size;
  }

  add(
    entry: Omit<PendingConfirmation, "expiresAt">,
    nowMs: number,
  ): PendingConfirmation {
    this.#sweep(nowMs);
    if (this.#entries.has(entry.taskId)) {
      throw new Error("task_id 重复");
    }
    if (this.#entries.size >= this.#maxEntries) {
      // 满了就拒绝新的，不挤掉还没过期的：挤掉等于让员工的确认莫名失效
      throw new ConfirmationStoreFullError();
    }
    const confirmation: PendingConfirmation = { ...entry, expiresAt: nowMs + this.#ttlMs };
    this.#entries.set(entry.taskId, confirmation);
    return confirmation;
  }

  /**
   * 领取：成功就删掉，之后同一张卡片再点都是 not_found。
   * 非本人点击**不删**：别人点不能把发起人的确认作废。
   */
  claim(
    taskId: string,
    clicker: { readonly platform: SourcePlatform; readonly platformUserId: string },
    nowMs: number,
  ): ClaimResult {
    const entry = this.#entries.get(taskId);
    if (entry === undefined) {
      return { ok: false, reason: "not_found" };
    }
    if (entry.expiresAt <= nowMs) {
      this.#entries.delete(taskId);
      return { ok: false, reason: "expired" };
    }
    if (entry.platform !== clicker.platform || entry.platformUserId !== clicker.platformUserId) {
      return { ok: false, reason: "not_owner" };
    }
    this.#entries.delete(taskId);
    return { ok: true, confirmation: entry };
  }

  #sweep(nowMs: number): void {
    // 按插入顺序迭代；TTL 固定，所以过期的都在前面
    for (const [taskId, entry] of this.#entries) {
      if (entry.expiresAt > nowMs) {
        break;
      }
      this.#entries.delete(taskId);
    }
  }
}
