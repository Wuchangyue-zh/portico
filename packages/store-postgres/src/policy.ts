/**
 * 从 Postgres 加载策略（Console 设计 §5.2）。
 *
 * - `revision()` 只查一行，每个刷新周期都调；
 * - `load()` 在**一个只读、可重复读的事务**里读全部策略表：读到的各张表来自同一个快照，
 *   不会出现"员工已经删了、组成员关系还在"这种半截状态。
 *
 * 只读。写入由 @portico/console 负责（它是唯一的写入方）。
 */
import { GroupPolicy } from "@portico/runtime";
import type { PolicyLoader, PolicySet, SubjectRecord } from "@portico/runtime";
import { accountKey } from "@portico/runtime";

import type { StorePool } from "./pool.ts";

export class PostgresPolicyLoader implements PolicyLoader {
  readonly #pool: StorePool;
  readonly #orgId: string;

  constructor(pool: StorePool, orgId: string) {
    this.#pool = pool;
    this.#orgId = orgId;
  }

  async revision(): Promise<number> {
    const result = await this.#pool.query<{ revision: string }>(
      "SELECT revision::text AS revision FROM policy_revisions WHERE org_id = $1",
      [this.#orgId],
    );
    const row = result.rows[0];
    return row === undefined ? 0 : Number(row.revision);
  }

  /**
   * 写心跳（第 10 轮复核 R10-09）：`consumer` 是 runtime 或 im-bot，`instance` 区分同一类的不同进程。
   * 时间用数据库的 now()：Console 也用数据库时间判断"多久没心跳"，两边不受各自时钟偏差影响。
   */
  async heartbeat(consumer: "runtime" | "im-bot", instance: string, revision: number): Promise<void> {
    await this.#pool.query(
      `INSERT INTO policy_consumers (org_id, consumer, instance, revision, seen_at) VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (org_id, consumer, instance) DO UPDATE SET revision = EXCLUDED.revision, seen_at = EXCLUDED.seen_at`,
      [this.#orgId, consumer, instance, revision],
    );
  }

  async load(): Promise<PolicySet> {
    const org = this.#orgId;
    return this.#pool.transaction(async (client) => {
      await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");

      const revision = await client.query<{ revision: string }>(
        "SELECT revision::text AS revision FROM policy_revisions WHERE org_id = $1",
        [org],
      );
      const subjects = await client.query<{ subject_id: string; display_name: string; status: string }>(
        "SELECT subject_id, display_name, status FROM subjects WHERE org_id = $1",
        [org],
      );
      const accounts = await client.query<{ platform: string; platform_user_id: string; subject_id: string }>(
        "SELECT platform, platform_user_id, subject_id FROM subject_accounts WHERE org_id = $1",
        [org],
      );
      const groups = await client.query<{ group_name: string }>(
        "SELECT group_name FROM policy_groups WHERE org_id = $1",
        [org],
      );
      const members = await client.query<{ group_name: string; subject_id: string }>(
        "SELECT group_name, subject_id FROM group_members WHERE org_id = $1",
        [org],
      );
      const permissions = await client.query<{ group_name: string; permission: string }>(
        "SELECT group_name, permission FROM group_permissions WHERE org_id = $1",
        [org],
      );
      const scopes = await client.query<{ group_name: string; dimension: string; scope_values: string[] }>(
        "SELECT group_name, dimension, scope_values FROM group_scopes WHERE org_id = $1",
        [org],
      );
      const overrides = await client.query<{ capability_id: string; reason: string }>(
        "SELECT capability_id, reason FROM capability_overrides WHERE org_id = $1 AND state = 'disabled'",
        [org],
      );

      const subjectMap = new Map<string, SubjectRecord>();
      for (const row of subjects.rows) {
        // 库里有 CHECK 约束；这里仍按"不认识的状态 = 停用"收窄，读路径不靠"理论上"
        subjectMap.set(row.subject_id, {
          displayName: row.display_name,
          status: row.status === "active" ? "active" : "disabled",
        });
      }

      const accountMap = new Map<string, string>();
      for (const row of accounts.rows) {
        accountMap.set(accountKey(row.platform, row.platform_user_id), row.subject_id);
      }

      const memberships = new Map<string, Set<string>>();
      for (const row of members.rows) {
        const set = memberships.get(row.subject_id) ?? new Set<string>();
        set.add(row.group_name);
        memberships.set(row.subject_id, set);
      }

      const groupPermissions = new Map<string, string[]>();
      const groupScopes = new Map<string, Record<string, string[]>>();
      for (const row of groups.rows) {
        groupPermissions.set(row.group_name, []);
        groupScopes.set(row.group_name, Object.create(null) as Record<string, string[]>);
      }
      for (const row of permissions.rows) {
        groupPermissions.get(row.group_name)?.push(row.permission);
      }
      for (const row of scopes.rows) {
        const scope = groupScopes.get(row.group_name);
        if (scope !== undefined) {
          scope[row.dimension] = [...row.scope_values];
        }
      }

      const groupMap = new Map<string, GroupPolicy>();
      for (const [name, perms] of groupPermissions) {
        groupMap.set(name, new GroupPolicy({ permissions: perms, scope: { ...groupScopes.get(name) } }));
      }

      const disabled = new Map<string, string>();
      for (const row of overrides.rows) {
        disabled.set(row.capability_id, row.reason);
      }

      const revisionRow = revision.rows[0];
      return {
        revision: revisionRow === undefined ? 0 : Number(revisionRow.revision),
        authoritative: true,
        groups: groupMap,
        subjects: subjectMap,
        accounts: accountMap,
        memberships,
        disabledCapabilities: disabled,
      };
    });
  }
}

/** 心跳里的进程标识：主机名 + 进程号，截成合规的字符集。 */
export function consumerInstanceId(hostname: string, pid: number): string {
  const host = hostname.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 100) || "host";
  return `${host}:${String(pid)}`;
}
