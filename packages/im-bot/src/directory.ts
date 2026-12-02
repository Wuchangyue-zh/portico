/**
 * 身份目录：IM 平台账号 → 旧系统认识的员工标识（认证设计 §10.4 / §10.5）。
 *
 * 同一个员工在钉钉、企业微信里的 userid 不一样，而旧系统只认工号。这里是机器人服务里
 * **唯一**把平台账号翻译成工号的地方，签断言用的 sub 只能来自这里。
 *
 * 规则：
 *   - 查不到就返回 null，调用方必须拒绝并告诉员工"未开通"，**绝不拿 userid 冒充工号**；
 *   - 目录数据在构造时按 runtime 的同一套格式规则校验，不合规就整体拒绝加载；
 *   - 用 Map 存，不用普通对象：`__proto__`、`constructor` 这类键不能命中原型链。
 */
import { MAX_GROUPS, accountKey, isValidGroupName, isValidSubjectId } from "@portico/runtime";
import type { PolicySource } from "@portico/runtime";

import type { SourcePlatform } from "./assertion-signer.ts";

export interface DirectoryEntry {
  /** 旧系统认识的员工标识（通常是工号）。 */
  readonly subjectId: string;
  readonly displayName?: string;
  /** 组名，由 Portico 的 GroupPolicy 映射成权限与数据范围。 */
  readonly groups: readonly string[];
}

export interface IdentityDirectory {
  lookup(platform: SourcePlatform, platformUserId: string): Promise<DirectoryEntry | null>;
}

export class DirectoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DirectoryError";
  }
}

/** 目录的键：`平台:平台账号`。 */
const DIRECTORY_KEY = /^(dingtalk|wecom):([A-Za-z0-9._@-]{1,128})$/;
const ENTRY_FIELDS = new Set(["sub", "name", "groups"]);

/** 目录最多这么多条：静态目录是给小范围试点用的，全员目录应走通讯录接口。 */
export const MAX_STATIC_DIRECTORY_ENTRIES = 5000;

function validateEntry(raw: unknown, label: string): DirectoryEntry {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new DirectoryError(`${label}必须是对象`);
  }
  const fields = raw as Record<string, unknown>;
  for (const key of Object.keys(fields)) {
    if (!ENTRY_FIELDS.has(key)) {
      throw new DirectoryError(`${label}含未知字段：${JSON.stringify(key.slice(0, 32))}`);
    }
  }
  const sub = fields["sub"];
  if (!isValidSubjectId(sub)) {
    throw new DirectoryError(`${label}的 sub 不合规（1–128 位，字母、数字与 . _ @ : -）`);
  }
  const name = fields["name"];
  if (name !== undefined && (typeof name !== "string" || name === "" || name.length > 128)) {
    throw new DirectoryError(`${label}的 name 必须是 1–128 个字符的字符串`);
  }
  const groups = fields["groups"] ?? [];
  if (!Array.isArray(groups) || groups.length > MAX_GROUPS || !groups.every(isValidGroupName)) {
    throw new DirectoryError(`${label}的 groups 必须是组名字符串数组（最多 ${String(MAX_GROUPS)} 个）`);
  }
  return {
    subjectId: sub,
    ...(typeof name === "string" ? { displayName: name } : {}),
    groups: [...groups],
  };
}

/**
 * 静态目录：从一张表加载。键是 `wecom:zhangsan` 或 `dingtalk:xxx`。
 *
 *     {"wecom:zhangsan": {"sub": "E10023", "name": "张三", "groups": ["portico-sales-south"]}}
 */
export class StaticDirectory implements IdentityDirectory {
  readonly #entries: ReadonlyMap<string, DirectoryEntry>;

  constructor(table: Readonly<Record<string, unknown>>) {
    const rows = Object.entries(table);
    if (rows.length > MAX_STATIC_DIRECTORY_ENTRIES) {
      throw new DirectoryError(`静态目录最多 ${String(MAX_STATIC_DIRECTORY_ENTRIES)} 条`);
    }
    const entries = new Map<string, DirectoryEntry>();
    rows.forEach(([key, raw], index) => {
      if (!DIRECTORY_KEY.test(key)) {
        throw new DirectoryError(
          `第 ${String(index + 1)} 条的键不合规：必须是 wecom:<userid> 或 dingtalk:<userid>`,
        );
      }
      entries.set(key, validateEntry(raw, `第 ${String(index + 1)} 条`));
    });
    this.#entries = entries;
  }

  get size(): number {
    return this.#entries.size;
  }

  lookup(platform: SourcePlatform, platformUserId: string): Promise<DirectoryEntry | null> {
    return Promise.resolve(this.#entries.get(`${platform}:${platformUserId}`) ?? null);
  }
}

/** 从 `PORTICO_BOT_DIRECTORY` 的 JSON 文本建静态目录。不回显原文。 */
export function parseStaticDirectory(text: string | undefined): StaticDirectory {
  if (text === undefined || text.trim() === "") {
    throw new DirectoryError("需要配置 PORTICO_BOT_DIRECTORY（JSON：平台账号 → 员工）");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new DirectoryError("PORTICO_BOT_DIRECTORY 不是合法的 JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new DirectoryError("PORTICO_BOT_DIRECTORY 必须是 JSON 对象");
  }
  return new StaticDirectory(parsed as Record<string, unknown>);
}

export interface CachedDirectoryOptions {
  /** 查到的结果缓存多久。员工离职或调岗最多延迟这么久生效（认证设计 §10.5）。 */
  readonly positiveTtlMs?: number;
  /** 查不到的结果缓存多久：短一些，新开通的员工不用等太久。 */
  readonly negativeTtlMs?: number;
  readonly maxEntries?: number;
  readonly now?: () => number;
}

interface CacheSlot {
  readonly entry: DirectoryEntry | null;
  readonly expiresAt: number;
}

/**
 * 带缓存的目录。底层目录出错时**不缓存、直接抛**：查询失败不能被当成"查不到"，
 * 也不能把一次故障记成十分钟的"未开通"。
 */
export class CachedDirectory implements IdentityDirectory {
  readonly #inner: IdentityDirectory;
  readonly #positiveTtlMs: number;
  readonly #negativeTtlMs: number;
  readonly #maxEntries: number;
  readonly #now: () => number;
  readonly #cache = new Map<string, CacheSlot>();

  constructor(inner: IdentityDirectory, options: CachedDirectoryOptions = {}) {
    this.#inner = inner;
    this.#positiveTtlMs = options.positiveTtlMs ?? 10 * 60_000;
    this.#negativeTtlMs = options.negativeTtlMs ?? 60_000;
    this.#maxEntries = options.maxEntries ?? 10_000;
    this.#now = options.now ?? Date.now;
  }

  async lookup(platform: SourcePlatform, platformUserId: string): Promise<DirectoryEntry | null> {
    const key = `${platform}:${platformUserId}`;
    const now = this.#now();
    const hit = this.#cache.get(key);
    if (hit !== undefined && hit.expiresAt > now) {
      return hit.entry;
    }

    const entry = await this.#inner.lookup(platform, platformUserId);

    if (this.#cache.size >= this.#maxEntries) {
      for (const [cachedKey, slot] of this.#cache) {
        if (slot.expiresAt <= now) {
          this.#cache.delete(cachedKey);
        }
      }
      // 仍然满：丢最早放进去的一条。这只是缓存，丢了只会多查一次
      if (this.#cache.size >= this.#maxEntries) {
        const oldest = this.#cache.keys().next();
        if (oldest.done !== true) {
          this.#cache.delete(oldest.value);
        }
      }
    }
    this.#cache.delete(key);
    this.#cache.set(key, {
      entry,
      expiresAt: now + (entry === null ? this.#negativeTtlMs : this.#positiveTtlMs),
    });
    return entry;
  }
}

/**
 * 从策略来源读目录（db 模式，Console 设计 §5.3）。
 *
 * 来源本身每 10 秒刷新，所以这里不再加缓存：停用员工、改账号、移出组，最多一个刷新周期生效。
 * 未登记、已停用、或者来源不是 authoritative（code 模式）时一律返回 null。
 */
export class PolicyDirectory implements IdentityDirectory {
  readonly #source: PolicySource;

  constructor(source: PolicySource) {
    this.#source = source;
  }

  lookup(platform: SourcePlatform, platformUserId: string): Promise<DirectoryEntry | null> {
    const set = this.#source.current();
    if (!set.authoritative) {
      return Promise.resolve(null);
    }
    const subjectId = set.accounts.get(accountKey(platform, platformUserId));
    if (subjectId === undefined) {
      return Promise.resolve(null);
    }
    const subject = set.subjects.get(subjectId);
    if (subject?.status !== "active") {
      return Promise.resolve(null);
    }
    return Promise.resolve({
      subjectId,
      displayName: subject.displayName,
      groups: [...(set.memberships.get(subjectId) ?? [])].sort(),
    });
  }
}
