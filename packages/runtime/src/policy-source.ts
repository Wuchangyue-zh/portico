/**
 * 策略来源（Console 设计 §4 / §5.2 / §5.3）。
 *
 * 两种模式（`PORTICO_POLICY_SOURCE`）：
 *   - `code`（默认）：组策略写在代码里（`buildGroupPolicies()`），组成员关系由调用方带来
 *     （断言里的 groups、Obot 的 IdP 组头）。现有测试与演示都走这个模式；
 *   - `db`：数据库是唯一来源。员工、组成员关系、组权限与数据范围、能力停用名单都从库里读，
 *     **调用方带来的组一律忽略**——这样移出组和停用员工一样，最多一个刷新周期（10 秒）生效，
 *     不用等断言过期。
 *
 * 刷新：每 10 秒查一次版本号（一行），变了才整份重载。重载失败沿用上一份并记日志；
 * 冷启动加载失败直接抛错，进程不启动（fail-closed：绝不在"没有策略"的状态下对外服务）。
 */
import { AUDIT_REASON_CODES } from "./audit-reason.ts";
import { ValidationError } from "./errors.ts";
import type { Actor } from "./identity.ts";
import type { GroupPolicy } from "./integrations/obot.ts";

export type SubjectStatus = "active" | "disabled";

export interface SubjectRecord {
  readonly displayName: string;
  readonly status: SubjectStatus;
}

/** 某一时刻的完整策略。不可变：刷新时整份替换。 */
export interface PolicySet {
  /** 库里的版本号；code 模式恒为 0。 */
  readonly revision: number;
  /**
   * true 表示组成员关系与员工状态以这里为准（db 模式）：
   * 调用方带来的组被忽略，未登记或已停用的员工一律拒绝。
   */
  readonly authoritative: boolean;
  readonly groups: ReadonlyMap<string, GroupPolicy>;
  readonly subjects: ReadonlyMap<string, SubjectRecord>;
  /** `平台:平台账号` → 工号。见 {@link accountKey}。 */
  readonly accounts: ReadonlyMap<string, string>;
  /** 工号 → 所在组。 */
  readonly memberships: ReadonlyMap<string, ReadonlySet<string>>;
  /** 被临时停用的能力 → 停用原因。 */
  readonly disabledCapabilities: ReadonlyMap<string, string>;
}

export interface PolicySource {
  current(): PolicySet;
}

export function accountKey(platform: string, platformUserId: string): string {
  return `${platform}:${platformUserId}`;
}

/** code 模式：只有组策略，其余为空，`authoritative=false`。 */
export function codePolicySet(groups: Readonly<Record<string, GroupPolicy>>): PolicySet {
  return {
    revision: 0,
    authoritative: false,
    groups: new Map(Object.entries(groups)),
    subjects: new Map(),
    accounts: new Map(),
    memberships: new Map(),
    disabledCapabilities: new Map(),
  };
}

/** 固定不变的策略来源（code 模式与测试）。 */
export class StaticPolicySource implements PolicySource {
  #set: PolicySet;

  constructor(set: PolicySet) {
    this.#set = set;
  }

  current(): PolicySet {
    return this.#set;
  }

  /** 测试用：整份替换。 */
  replace(set: PolicySet): void {
    this.#set = set;
  }
}

export type PolicySourceMode = "code" | "db";

export function policySourceModeFromEnv(env: Readonly<Record<string, string | undefined>>): PolicySourceMode {
  const raw = env["PORTICO_POLICY_SOURCE"]?.trim() ?? "";
  if (raw === "" || raw === "code") {
    return "code";
  }
  if (raw === "db") {
    return "db";
  }
  throw new ValidationError("PORTICO_POLICY_SOURCE 只能是 code 或 db");
}

// ---- 访问守卫：停用名单 ----

export interface AccessDenial {
  readonly reasonCode: typeof AUDIT_REASON_CODES.SUBJECT_DISABLED | typeof AUDIT_REASON_CODES.CAPABILITY_DISABLED;
  /** 给调用方与审计 reason_detail 的说明。不含任何入参。 */
  readonly message: string;
}

/** 网关在鉴权之前调用。返回 null 表示放行。 */
export interface AccessGuard {
  check(actor: Actor, capabilityId: string): AccessDenial | null;
}

export const MESSAGE_SUBJECT_DISABLED = "你的账号未开通或已被停用";
export const MESSAGE_CAPABILITY_DISABLED = "该能力已被管理员临时停用";

/**
 * 按当前策略检查停用名单。
 *
 * 只能让结果"更少"：契约本来不可用的能力，这里不会让它可用（Console 设计 §5.4）。
 */
export class PolicyGuard implements AccessGuard {
  readonly #source: PolicySource;

  constructor(source: PolicySource) {
    this.#source = source;
  }

  check(actor: Actor, capabilityId: string): AccessDenial | null {
    const set = this.#source.current();
    if (set.authoritative && set.subjects.get(actor.subjectId)?.status !== "active") {
      return { reasonCode: AUDIT_REASON_CODES.SUBJECT_DISABLED, message: MESSAGE_SUBJECT_DISABLED };
    }
    if (set.disabledCapabilities.has(capabilityId)) {
      return { reasonCode: AUDIT_REASON_CODES.CAPABILITY_DISABLED, message: MESSAGE_CAPABILITY_DISABLED };
    }
    return null;
  }
}

// ---- 定时刷新 ----

/** 由存储实现（Postgres）提供。 */
export interface PolicyLoader {
  /** 只查版本号：便宜，每个周期都调。 */
  revision(): Promise<number>;
  /** 一致地读出整份策略（同一个快照）。 */
  load(): Promise<PolicySet>;
}

export const DEFAULT_POLICY_REFRESH_MS = 10_000;

export interface RefreshingPolicySourceOptions {
  readonly intervalMs?: number;
  /** 一行一个 JSON。缺省不输出。 */
  readonly log?: (line: string) => void;
  /**
   * 每个刷新周期成功后调用一次（启动时也调一次），参数是当前已加载的版本号。
   * 用来写心跳，让 Console 看得到"谁加载到了哪个版本"（第 10 轮复核 R10-09）。
   * 失败只记日志，不影响策略本身。
   */
  readonly heartbeat?: (revision: number) => Promise<void>;
}

export class RefreshingPolicySource implements PolicySource {
  readonly #loader: PolicyLoader;
  readonly #log: (line: string) => void;
  readonly #heartbeat: ((revision: number) => Promise<void>) | null;
  #set: PolicySet;
  #timer: ReturnType<typeof setInterval> | undefined;
  #inflight: Promise<boolean> | null = null;

  private constructor(
    loader: PolicyLoader,
    set: PolicySet,
    log: (line: string) => void,
    heartbeat: ((revision: number) => Promise<void>) | null,
  ) {
    this.#loader = loader;
    this.#set = set;
    this.#log = log;
    this.#heartbeat = heartbeat;
  }

  /**
   * 加载第一份策略并开始定时刷新。**加载失败直接抛错**：调用方据此拒绝启动。
   */
  static async start(
    loader: PolicyLoader,
    options: RefreshingPolicySourceOptions = {},
  ): Promise<RefreshingPolicySource> {
    const intervalMs = options.intervalMs ?? DEFAULT_POLICY_REFRESH_MS;
    if (!Number.isInteger(intervalMs) || intervalMs < 100) {
      throw new ValidationError("策略刷新间隔必须是不小于 100 的整数毫秒");
    }
    const set = await loader.load();
    const source = new RefreshingPolicySource(
      loader,
      set,
      options.log ?? ((): void => undefined),
      options.heartbeat ?? null,
    );
    source.#emit({ event: "policy.loaded", revision: set.revision, subjects: set.subjects.size, groups: set.groups.size });
    await source.#beat();
    const timer = setInterval(() => {
      void source.refresh();
    }, intervalMs);
    // 不让计时器拖住进程退出
    timer.unref();
    source.#timer = timer;
    return source;
  }

  current(): PolicySet {
    return this.#set;
  }

  /**
   * 查版本号，变了就重载。永不抛错：失败时沿用当前策略并记日志，返回 false。
   * 并发调用共享同一次刷新。
   */
  refresh(): Promise<boolean> {
    if (this.#inflight === null) {
      this.#inflight = this.#refreshOnce().finally(() => {
        this.#inflight = null;
      });
    }
    return this.#inflight;
  }

  close(): void {
    if (this.#timer !== undefined) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
  }

  async #refreshOnce(): Promise<boolean> {
    try {
      const revision = await this.#loader.revision();
      if (revision === this.#set.revision) {
        await this.#beat();
        return false;
      }
      const next = await this.#loader.load();
      const previous = this.#set.revision;
      this.#set = next;
      this.#emit({ event: "policy.reloaded", from: previous, revision: next.revision });
      await this.#beat();
      return true;
    } catch (error) {
      // 只记错误类别：数据库错误文案里可能有主机名与账号
      this.#emit({
        event: "policy.refresh_failed",
        error: error instanceof Error ? error.name : "unknown",
        keeping_revision: this.#set.revision,
      });
      return false;
    }
  }

  /** 写心跳。失败只记日志：心跳是给人看的，不能拖垮策略刷新。 */
  async #beat(): Promise<void> {
    if (this.#heartbeat === null) {
      return;
    }
    try {
      await this.#heartbeat(this.#set.revision);
    } catch (error) {
      this.#emit({ event: "policy.heartbeat_failed", error: error instanceof Error ? error.name : "unknown" });
    }
  }

  #emit(event: Record<string, unknown>): void {
    try {
      this.#log(JSON.stringify(event));
    } catch {
      // 日志不能拖垮服务
    }
  }
}
