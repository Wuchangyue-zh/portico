/**
 * 幂等记录的接口与内存实现。
 *
 * 为什么由网关统一做（设计 §2 P2）：原来的幂等流水在适配器里，只按幂等键存，
 * 而且重放检查发生在归属校验之前——别人拿到同一个键和同样的参数，就能拿到
 * 首次调用的结果。改到网关之后：
 *   - 键是 `org + sub + capability + key`，天然按调用人隔离；
 *   - 重放发生在鉴权与入参校验**之后**，权限被撤销后原来的键不能再重放出结果。
 *
 * 三种状态（设计 §5）：
 *   - `in_progress`：已占位，正在执行。租约到期视为 uncertain；
 *   - `succeeded`：执行完成，`response` 里有可重放的结果；
 *   - `uncertain`：超时或未知异常，**不再重新执行**，重放返回 UPSTREAM_UNAVAILABLE。
 *
 * 占位必须是原子的（设计 P5）：接口的 `claim` 语义是"要么我拿到，要么告诉我
 * 已有记录"。内存实现用单线程 Map 天然原子；Postgres 实现用
 * `INSERT … ON CONFLICT DO NOTHING RETURNING`。
 */

/**
 * 占位竞态专用的错误（§17 S-2）。
 *
 * 语义很窄：`claim` 撞到唯一约束（说明别人先占了），但**紧接着重读时记录已经
 * 不存在**（说明占位者刚好 release 了）。这不是错误状态，只是刚好错开，
 * 重新 claim 几乎一定成功。
 *
 * 网关**只**对这个错误重试。其余 claim 异常（连接失败、语句超时、权限问题）
 * 一律直接 fail-closed —— 原来对任何异常都重试 3 次，会把一次数据库故障
 * 放大成 4 次尝试。
 */
export class ClaimRaceError extends Error {
  constructor(message = "幂等占位冲突，但记录已被释放") {
    super(message);
    this.name = "ClaimRaceError";
  }
}

/**
 * 幂等记录的四种状态里，`unknown` 是一个**哨兵**：它表示"库里有这个记录，
 * 但当前代码不认识它的状态"（例如库先迁移到新版本、加进了 `resolved_executed`，
 * 而进程还是旧代码）。
 *
 * 它**绝不会被写回数据库**——所有收尾语句都带 `state = 'in_progress'` 条件。
 * 唯一正确的处置是 fail-closed：拒绝本次调用，返回 `UpstreamUnavailable`，
 * 既不执行适配器，也不改写记录。
 */
export type IdempotencyState =
  | "in_progress"
  | "succeeded"
  | "uncertain"
  /** 人工核对确认"上游已执行"（§16.3）。终态，重放返回 ALREADY_EXECUTED。 */
  | "resolved_executed"
  /** 哨兵：库里有、但代码不认识的状态。见下方说明。 */
  | "unknown";

/** 代码认识的状态（不含哨兵）。写入路径只接受这几个。 */
export const KNOWN_IDEMPOTENCY_STATES: ReadonlySet<string> = new Set([
  "in_progress",
  "succeeded",
  "uncertain",
  "resolved_executed",
]);

/**
 * 把数据库读到的原始字符串收窄成状态。
 *
 * 不认识的字符串一律返回 `"unknown"`，**不要**退回 `"in_progress"`：
 * 那会把它当成"正在执行"，要么给出 retryable 冲突（诱导重试），要么在租约
 * 过期后反复尝试收尾（0 行不生效）并重读，形成死循环。
 */
export function parseIdempotencyState(raw: string): IdempotencyState {
  return KNOWN_IDEMPOTENCY_STATES.has(raw) ? (raw as IdempotencyState) : "unknown";
}

/**
 * 这个状态是不是代码认识的那三个之一。
 *
 * 网关用它做 fail-closed 判断：不认识的（包括哨兵 `unknown` 和任何第三方
 * 仓储实现返回的原始字符串）一律拒绝执行。
 */
export function isKnownIdempotencyState(state: string): boolean {
  return KNOWN_IDEMPOTENCY_STATES.has(state);
}

/** 幂等记录的主键：按调用人隔离。 */
export interface IdempotencyScope {
  readonly orgId: string;
  readonly actorId: string;
  readonly capabilityId: string;
  readonly idempotencyKey: string;
}

export interface IdempotencyRecord {
  readonly scope: IdempotencyScope;
  /** canonicalDigest(effective_params)。同一键配不同参数必须拒绝。 */
  readonly requestDigest: string;
  readonly state: IdempotencyState;
  /** 只在 succeeded 时非空。restricted 数据不缓存，这里也是 null。 */
  readonly response: unknown;
  readonly traceId: string;
  readonly createdAt: Date;
  readonly lockedUntil: Date;
  readonly expiresAt: Date;
}

export interface ClaimInput {
  readonly scope: IdempotencyScope;
  readonly requestDigest: string;
  readonly traceId: string;
  /** 执行租约：超过这个时间还没收尾，就按 uncertain 处理。 */
  readonly leaseMs: number;
  /** 保留期，默认 24 小时（设计 §10 第 4 条）。 */
  readonly ttlMs: number;
  readonly now?: Date;
}

export type ClaimResult =
  | { readonly kind: "claimed"; readonly record: IdempotencyRecord }
  | { readonly kind: "existing"; readonly record: IdempotencyRecord };

/**
 * 幂等记录的存储。所有方法都可能抛错——网关按 fail-closed 处理：
 * 占位失败就不要执行适配器。
 */
export interface IdempotencyStore {
  /** 原子占位。已有记录时返回它，不覆盖。 */
  claim(input: ClaimInput): Promise<ClaimResult>;
  /**
   * 执行成功：置 succeeded 并保存可重放的响应。
   *
   * `traceId` 是**本次占位**的 trace。只在该记录仍是 in_progress 且 trace 匹配时才生效：
   * 否则一个持有过期快照的调用方能把别人已经写好的 succeeded 覆盖掉（C-2）。
   * 影响 0 行时返回 false（不抛错），由网关记一条 \`idempotency.stale_finalize\`。
   */
  complete(scope: IdempotencyScope, response: unknown, traceId: string): Promise<boolean>;
  /** 明确的业务失败：删除占位，允许同一个键重试。同样必须匹配本次占位的 trace。 */
  release(scope: IdempotencyScope, traceId: string): Promise<boolean>;
  /**
   * 超时或未知异常：置 uncertain，之后不再重新执行。
   *
   * 同样只对"本次占位且仍是 in_progress"的记录生效——succeeded 是终态。
   */
  markUncertain(scope: IdempotencyScope, traceId: string): Promise<boolean>;
  get(scope: IdempotencyScope): Promise<IdempotencyRecord | null>;
}

function scopeKey(scope: IdempotencyScope): string {
  // 用不可打印字符分隔，避免 ID 内容影响合成键（与 registry 的做法一致）
  return [scope.orgId, scope.actorId, scope.capabilityId, scope.idempotencyKey].join("\u0000");
}

/** 内存实现：单进程、单线程，够单元测试与单机演示用（P5 的跨进程问题仍在）。 */
export class MemoryIdempotencyStore implements IdempotencyStore {
  readonly #records = new Map<string, IdempotencyRecord>();

  // eslint-disable-next-line @typescript-eslint/require-await -- 接口要求 Promise
  async claim(input: ClaimInput): Promise<ClaimResult> {
    const now = input.now ?? new Date();
    const key = scopeKey(input.scope);
    const existing = this.#records.get(key);
    if (existing !== undefined) {
      return { kind: "existing", record: existing };
    }

    const record: IdempotencyRecord = {
      scope: input.scope,
      requestDigest: input.requestDigest,
      state: "in_progress",
      response: null,
      traceId: input.traceId,
      createdAt: now,
      lockedUntil: new Date(now.getTime() + input.leaseMs),
      expiresAt: new Date(now.getTime() + input.ttlMs),
    };
    this.#records.set(key, record);
    return { kind: "claimed", record };
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- 接口要求 Promise
  async complete(scope: IdempotencyScope, response: unknown, traceId: string): Promise<boolean> {
    const key = scopeKey(scope);
    const existing = this.#records.get(key);
    // C-2：只有"本次占位且仍在执行"才允许收尾。succeeded / uncertain 都是终态。
    if (existing?.state !== "in_progress" || existing.traceId !== traceId) {
      return false;
    }
    this.#records.set(key, { ...existing, state: "succeeded", response });
    return true;
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- 接口要求 Promise
  async release(scope: IdempotencyScope, traceId: string): Promise<boolean> {
    const key = scopeKey(scope);
    const existing = this.#records.get(key);
    if (existing?.state !== "in_progress" || existing.traceId !== traceId) {
      return false;
    }
    this.#records.delete(key);
    return true;
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- 接口要求 Promise
  async markUncertain(scope: IdempotencyScope, traceId: string): Promise<boolean> {
    const key = scopeKey(scope);
    const existing = this.#records.get(key);
    if (existing?.state !== "in_progress" || existing.traceId !== traceId) {
      return false;
    }
    this.#records.set(key, { ...existing, state: "uncertain", response: null });
    return true;
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- 接口要求 Promise
  async get(scope: IdempotencyScope): Promise<IdempotencyRecord | null> {
    return this.#records.get(scopeKey(scope)) ?? null;
  }
}

/**
 * 判断一条 in_progress 记录是否已过租约。
 *
 * 过租约意味着"执行者可能已经写完但没来得及收尾"——按 uncertain 处理，
 * 绝不能重新执行（P6）。
 */
export function leaseExpired(record: IdempotencyRecord, now: Date = new Date()): boolean {
  return record.state === "in_progress" && record.lockedUntil.getTime() <= now.getTime();
}
