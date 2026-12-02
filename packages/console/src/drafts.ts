/**
 * 待确认的策略改动（设计 §7"改错权限"）：每次编辑先生成草稿，显示差异与受影响的人数，
 * 管理员确认后才写库。
 *
 * - 草稿只存在内存里，绑定到创建它的会话：别的会话（哪怕同一个人）拿着 ID 也打不开；
 * - 10 分钟过期；确认或取消后立即作废；
 * - 草稿记下编辑时的版本号，确认时如果库里的版本变了就拒绝（乐观锁），不会覆盖别人的改动；
 * - Console 只跑一个进程（设计 §4），所以不需要共享存储。重启后草稿全部作废，重新编辑即可。
 */
import type { PolicyFile } from "./policy-file.ts";
import type { PolicyDiff } from "./policy-model.ts";
import { newToken } from "./tokens.ts";

export const DRAFT_TTL_MS = 10 * 60_000;
export const MAX_DRAFTS = 1_000;

export interface PolicyDraft {
  readonly id: string;
  readonly sessionHash: string;
  readonly orgId: string;
  readonly title: string;
  /** admin_events 里的 action，例如 policy.employee_update。 */
  readonly action: string;
  readonly baseRevision: number;
  readonly target: PolicyFile;
  readonly diff: PolicyDiff;
  /** 确认后跳到哪里。 */
  readonly returnTo: string;
  readonly expiresAt: number;
}

export class DraftStore {
  readonly #drafts = new Map<string, PolicyDraft>();

  create(draft: Omit<PolicyDraft, "id" | "expiresAt">, nowMs: number): PolicyDraft {
    this.#sweep(nowMs);
    if (this.#drafts.size >= MAX_DRAFTS) {
      // 只是草稿：满了丢最早的一份，最坏情况是那位管理员要重新编辑一次
      const oldest = this.#drafts.keys().next();
      if (oldest.done !== true) {
        this.#drafts.delete(oldest.value);
      }
    }
    const created: PolicyDraft = { ...draft, id: newToken(), expiresAt: nowMs + DRAFT_TTL_MS };
    this.#drafts.set(created.id, created);
    return created;
  }

  /** 只有同一个会话才拿得到。 */
  get(id: string, sessionHash: string, nowMs: number): PolicyDraft | null {
    const draft = this.#drafts.get(id);
    if (draft?.sessionHash !== sessionHash) {
      return null;
    }
    if (draft.expiresAt <= nowMs) {
      this.#drafts.delete(id);
      return null;
    }
    return draft;
  }

  /** 领取并作废：确认、取消都调它。 */
  take(id: string, sessionHash: string, nowMs: number): PolicyDraft | null {
    const draft = this.get(id, sessionHash, nowMs);
    if (draft !== null) {
      this.#drafts.delete(id);
    }
    return draft;
  }

  get size(): number {
    return this.#drafts.size;
  }

  #sweep(nowMs: number): void {
    for (const [id, draft] of this.#drafts) {
      if (draft.expiresAt <= nowMs) {
        this.#drafts.delete(id);
      }
    }
  }
}
