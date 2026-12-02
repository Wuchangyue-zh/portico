/**
 * 策略的写入：导入、导出、员工停用/恢复、能力停用/恢复（Console 设计 §5 / §9）。
 *
 * 所有改动都在**一个事务**里完成三件事：改策略表（触发器自动把版本号加 1）、
 * 写一份完整快照到 policy_snapshots、写一条 admin_events。任何一步失败整体回滚。
 *
 * 并发：同一组织的改动用 advisory lock 串行化，快照与版本号一一对应。
 */
import type { PoolClient } from "pg";

import type { StorePool } from "@portico/store-postgres";

import type { EmployeeSpec, Platform, PolicyFile, PolicyGroupSpec } from "./policy-file.ts";
import { PLATFORMS, policyFileToJson } from "./policy-file.ts";
import { recordAdminEventWith } from "./store.ts";

export class PolicyAdminError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyAdminError";
  }
}

export interface PolicyChangeResult {
  readonly revision: number;
}

async function lockOrg(client: PoolClient, orgId: string): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtext('portico.policy'), hashtext($1))", [orgId]);
}

async function currentRevision(client: PoolClient, orgId: string): Promise<number> {
  const result = await client.query<{ revision: string }>(
    "SELECT revision::text AS revision FROM policy_revisions WHERE org_id = $1",
    [orgId],
  );
  const row = result.rows[0];
  return row === undefined ? 0 : Number(row.revision);
}

/** 从库里读出当前策略，格式与导入文件相同。 */
export async function exportPolicyWith(client: PoolClient, orgId: string): Promise<PolicyFile> {
  const groups = await client.query<{ group_name: string; description: string }>(
    "SELECT group_name, description FROM policy_groups WHERE org_id = $1 ORDER BY group_name",
    [orgId],
  );
  const permissions = await client.query<{ group_name: string; permission: string }>(
    "SELECT group_name, permission FROM group_permissions WHERE org_id = $1 ORDER BY group_name, permission",
    [orgId],
  );
  const scopes = await client.query<{ group_name: string; dimension: string; scope_values: string[] }>(
    "SELECT group_name, dimension, scope_values FROM group_scopes WHERE org_id = $1 ORDER BY group_name, dimension",
    [orgId],
  );
  const subjects = await client.query<{ subject_id: string; display_name: string; status: string }>(
    "SELECT subject_id, display_name, status FROM subjects WHERE org_id = $1 ORDER BY subject_id",
    [orgId],
  );
  const members = await client.query<{ group_name: string; subject_id: string }>(
    "SELECT group_name, subject_id FROM group_members WHERE org_id = $1 ORDER BY subject_id, group_name",
    [orgId],
  );
  const accounts = await client.query<{ platform: string; platform_user_id: string; subject_id: string }>(
    "SELECT platform, platform_user_id, subject_id FROM subject_accounts WHERE org_id = $1",
    [orgId],
  );
  const overrides = await client.query<{ capability_id: string; reason: string }>(
    "SELECT capability_id, reason FROM capability_overrides WHERE org_id = $1 ORDER BY capability_id",
    [orgId],
  );

  const groupMap = new Map<string, PolicyGroupSpec>();
  for (const row of groups.rows) {
    groupMap.set(row.group_name, {
      description: row.description,
      permissions: permissions.rows.filter((perm) => perm.group_name === row.group_name).map((perm) => perm.permission),
      scope: Object.fromEntries(
        scopes.rows
          .filter((scope) => scope.group_name === row.group_name)
          .map((scope) => [scope.dimension, [...scope.scope_values].sort()]),
      ),
    });
  }

  const employees: EmployeeSpec[] = subjects.rows.map((row) => {
    const own: Partial<Record<Platform, string>> = {};
    for (const account of accounts.rows) {
      if (account.subject_id === row.subject_id && (PLATFORMS as readonly string[]).includes(account.platform)) {
        own[account.platform as Platform] = account.platform_user_id;
      }
    }
    return {
      subjectId: row.subject_id,
      name: row.display_name,
      status: row.status === "active" ? "active" : "disabled",
      groups: members.rows.filter((member) => member.subject_id === row.subject_id).map((member) => member.group_name),
      accounts: own,
    };
  });

  return {
    groups: groupMap,
    employees,
    disabledCapabilities: new Map(overrides.rows.map((row) => [row.capability_id, row.reason])),
  };
}

/** 写快照与 Console 操作审计。调用方已经在事务里、已经加了锁。 */
async function snapshotAndRecord(
  client: PoolClient,
  orgId: string,
  actor: string,
  now: Date,
  action: string,
  target: string | null,
  detail: Readonly<Record<string, unknown>>,
): Promise<PolicyChangeResult> {
  const revision = await currentRevision(client, orgId);
  const snapshot = policyFileToJson(await exportPolicyWith(client, orgId));
  await client.query(
    `INSERT INTO policy_snapshots (org_id, revision, snapshot, created_by, created_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [orgId, revision, JSON.stringify(snapshot), actor, now],
  );
  await recordAdminEventWith(client, now, {
    orgId,
    adminSubjectId: actor,
    action,
    target,
    detail: { ...detail, revision },
  });
  return { revision };
}

export interface ImportSummary {
  readonly groups: number;
  readonly employees: number;
  readonly accounts: number;
  readonly memberships: number;
  readonly disabledCapabilities: number;
}

export function summarize(policy: PolicyFile): ImportSummary {
  return {
    groups: policy.groups.size,
    employees: policy.employees.length,
    accounts: policy.employees.reduce((sum, employee) => sum + Object.keys(employee.accounts).length, 0),
    memberships: policy.employees.reduce((sum, employee) => sum + employee.groups.length, 0),
    disabledCapabilities: policy.disabledCapabilities.size,
  };
}

/**
 * 首次导入（设计 §9）。组织里已有任何策略数据时拒绝：之后的修改走专门的命令或 Console 页面，
 * 不允许用"再导一次"覆盖——那样看不出改了什么。
 */
export async function importPolicy(
  pool: StorePool,
  orgId: string,
  policy: PolicyFile,
  actor: string,
  now: Date,
): Promise<PolicyChangeResult> {
  return pool.transaction(async (client) => {
    await lockOrg(client, orgId);
    const existing = await client.query<{ total: string }>(
      `SELECT ((SELECT count(*) FROM subjects WHERE org_id = $1)
             + (SELECT count(*) FROM policy_groups WHERE org_id = $1)
             + (SELECT count(*) FROM capability_overrides WHERE org_id = $1))::text AS total`,
      [orgId],
    );
    if (Number(existing.rows[0]?.total ?? "0") > 0) {
      throw new PolicyAdminError(`组织 ${orgId} 已有策略数据，拒绝导入。之后的修改请用专门的命令（或 Console 页面）。`);
    }

    for (const [name, group] of policy.groups) {
      await client.query(
        "INSERT INTO policy_groups (org_id, group_name, description, created_at) VALUES ($1, $2, $3, $4)",
        [orgId, name, group.description, now],
      );
      for (const permission of group.permissions) {
        await client.query("INSERT INTO group_permissions (org_id, group_name, permission) VALUES ($1, $2, $3)", [
          orgId,
          name,
          permission,
        ]);
      }
      for (const [dimension, values] of Object.entries(group.scope)) {
        await client.query(
          "INSERT INTO group_scopes (org_id, group_name, dimension, scope_values) VALUES ($1, $2, $3, $4)",
          [orgId, name, dimension, values],
        );
      }
    }

    for (const employee of policy.employees) {
      await client.query(
        `INSERT INTO subjects (org_id, subject_id, display_name, status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $5)`,
        [orgId, employee.subjectId, employee.name, employee.status, now],
      );
      for (const platform of PLATFORMS) {
        const userId = employee.accounts[platform];
        if (userId !== undefined) {
          await client.query(
            `INSERT INTO subject_accounts (org_id, platform, platform_user_id, subject_id, created_at)
             VALUES ($1, $2, $3, $4, $5)`,
            [orgId, platform, userId, employee.subjectId, now],
          );
        }
      }
      for (const group of employee.groups) {
        await client.query("INSERT INTO group_members (org_id, group_name, subject_id) VALUES ($1, $2, $3)", [
          orgId,
          group,
          employee.subjectId,
        ]);
      }
    }

    for (const [capabilityId, reason] of policy.disabledCapabilities) {
      await client.query(
        `INSERT INTO capability_overrides (org_id, capability_id, state, reason, updated_by, updated_at)
         VALUES ($1, $2, 'disabled', $3, $4, $5)`,
        [orgId, capabilityId, reason, actor, now],
      );
    }

    return snapshotAndRecord(client, orgId, actor, now, "policy.import", null, { ...summarize(policy) });
  });
}

/** 停用 / 恢复员工。返回 null 表示没有变化（员工不存在或已经是目标状态）。 */
export async function setSubjectStatus(
  pool: StorePool,
  orgId: string,
  subjectId: string,
  status: "active" | "disabled",
  actor: string,
  now: Date,
): Promise<PolicyChangeResult | null> {
  return pool.transaction(async (client) => {
    await lockOrg(client, orgId);
    const result = await client.query(
      "UPDATE subjects SET status = $3, updated_at = $4 WHERE org_id = $1 AND subject_id = $2 AND status <> $3",
      [orgId, subjectId, status, now],
    );
    if ((result.rowCount ?? 0) === 0) {
      return null;
    }
    return snapshotAndRecord(
      client,
      orgId,
      actor,
      now,
      status === "disabled" ? "policy.subject_disable" : "policy.subject_enable",
      subjectId,
      {},
    );
  });
}

/** 停用能力（只能收紧）。已停用时更新原因。 */
export async function disableCapability(
  pool: StorePool,
  orgId: string,
  capabilityId: string,
  reason: string,
  actor: string,
  now: Date,
): Promise<PolicyChangeResult> {
  if (!/^[a-z][a-z0-9_.-]{0,127}$/.test(capabilityId)) {
    throw new PolicyAdminError("能力 ID 不合规");
  }
  const trimmed = reason.trim();
  if (trimmed === "" || trimmed.length > 200) {
    throw new PolicyAdminError("停用原因必须是 1–200 字的文本");
  }
  return pool.transaction(async (client) => {
    await lockOrg(client, orgId);
    await client.query(
      `INSERT INTO capability_overrides (org_id, capability_id, state, reason, updated_by, updated_at)
       VALUES ($1, $2, 'disabled', $3, $4, $5)
       ON CONFLICT (org_id, capability_id) DO UPDATE SET reason = $3, updated_by = $4, updated_at = $5`,
      [orgId, capabilityId, trimmed, actor, now],
    );
    return snapshotAndRecord(client, orgId, actor, now, "policy.capability_disable", capabilityId, { reason: trimmed });
  });
}

/** 恢复能力。返回 null 表示本来就没停用。 */
export async function enableCapability(
  pool: StorePool,
  orgId: string,
  capabilityId: string,
  actor: string,
  now: Date,
): Promise<PolicyChangeResult | null> {
  return pool.transaction(async (client) => {
    await lockOrg(client, orgId);
    const result = await client.query("DELETE FROM capability_overrides WHERE org_id = $1 AND capability_id = $2", [
      orgId,
      capabilityId,
    ]);
    if ((result.rowCount ?? 0) === 0) {
      return null;
    }
    return snapshotAndRecord(client, orgId, actor, now, "policy.capability_enable", capabilityId, {});
  });
}
