/**
 * 策略文件的内存运算：转成运行时的 PolicySet、算差异、授权模拟（Console 设计 §8）。
 *
 * 都是纯函数，不碰数据库，方便单独测试。
 */
import { validateInput } from "@portico/contract";
import type { CapabilityContract } from "@portico/contract";
import {
  AUDIT_REASON_CODES,
  GroupPolicy,
  IdentityBridge,
  PolicyGuard,
  StaticPolicySource,
  accountKey,
  authorize,
} from "@portico/runtime";
import type { Actor, CapabilityRegistry, PolicySet, SubjectRecord } from "@portico/runtime";

import type { EmployeeSpec, PolicyFile, PolicyGroupSpec } from "./policy-file.ts";
import { PLATFORMS } from "./policy-file.ts";

/** 策略文件 → 运行时用的 PolicySet（db 模式：authoritative）。 */
export function policyFileToSet(policy: PolicyFile, revision: number): PolicySet {
  const groups = new Map<string, GroupPolicy>();
  for (const [name, group] of policy.groups) {
    groups.set(name, new GroupPolicy({ permissions: group.permissions, scope: group.scope }));
  }
  const subjects = new Map<string, SubjectRecord>();
  const accounts = new Map<string, string>();
  const memberships = new Map<string, Set<string>>();
  for (const employee of policy.employees) {
    subjects.set(employee.subjectId, { displayName: employee.name, status: employee.status });
    for (const platform of PLATFORMS) {
      const userId = employee.accounts[platform];
      if (userId !== undefined) {
        accounts.set(accountKey(platform, userId), employee.subjectId);
      }
    }
    memberships.set(employee.subjectId, new Set(employee.groups));
  }
  return {
    revision,
    authoritative: true,
    groups,
    subjects,
    accounts,
    memberships,
    disabledCapabilities: new Map(policy.disabledCapabilities),
  };
}

/** 一个员工在当前策略下实际拿到的权限与数据范围。 */
export function effectiveActor(set: PolicySet, subjectId: string, orgId: string): Actor {
  const bridge = IdentityBridge.fromSource(new StaticPolicySource(set), { orgId });
  return bridge.resolveCaller({
    subjectId,
    displayName: set.subjects.get(subjectId)?.displayName ?? subjectId,
    groups: new Set(),
  });
}

// ---- 差异 ----

export interface PolicyDiff {
  /** 给人看的变更，每条一行。 */
  readonly changes: readonly string[];
  /** 权限或数据范围可能变化的员工。 */
  readonly affectedSubjects: ReadonlySet<string>;
}

function sameList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function listDelta(label: string, before: readonly string[], after: readonly string[]): string[] {
  const added = after.filter((value) => !before.includes(value));
  const removed = before.filter((value) => !after.includes(value));
  const lines: string[] = [];
  if (added.length > 0) {
    lines.push(`${label} 增加：${added.join("、")}`);
  }
  if (removed.length > 0) {
    lines.push(`${label} 去掉：${removed.join("、")}`);
  }
  return lines;
}

function groupDiff(name: string, before: PolicyGroupSpec, after: PolicyGroupSpec): string[] {
  const lines: string[] = [];
  if (before.description !== after.description) {
    lines.push(`组 ${name}：说明改为"${after.description}"`);
  }
  for (const line of listDelta("权限", before.permissions, after.permissions)) {
    lines.push(`组 ${name}：${line}`);
  }
  const dimensions = [...new Set([...Object.keys(before.scope), ...Object.keys(after.scope)])].sort();
  for (const dimension of dimensions) {
    const was = before.scope[dimension] ?? [];
    const now = after.scope[dimension] ?? [];
    if (!sameList(was, now)) {
      lines.push(
        `组 ${name}：数据范围 ${dimension} 从 [${was.join(", ") || "无"}] 改为 [${now.join(", ") || "无"}]`,
      );
    }
  }
  return lines;
}

function accountsText(employee: EmployeeSpec): string {
  return PLATFORMS.map((platform) => (employee.accounts[platform] === undefined ? "" : `${platform}:${employee.accounts[platform] ?? ""}`))
    .filter((text) => text !== "")
    .join(" ");
}

/** 两份策略的差异。员工"消失"按停用处理（见 policy-admin.replacePolicy）。 */
export function diffPolicy(before: PolicyFile, after: PolicyFile): PolicyDiff {
  const changes: string[] = [];
  const affected = new Set<string>();
  const changedGroups = new Set<string>();

  const groupNames = [...new Set([...before.groups.keys(), ...after.groups.keys()])].sort();
  for (const name of groupNames) {
    const was = before.groups.get(name);
    const now = after.groups.get(name);
    if (was === undefined && now !== undefined) {
      changes.push(`新建组 ${name}（权限 ${now.permissions.join("、") || "无"}）`);
      changedGroups.add(name);
    } else if (was !== undefined && now === undefined) {
      changes.push(`删除组 ${name}`);
      changedGroups.add(name);
    } else if (was !== undefined && now !== undefined) {
      const lines = groupDiff(name, was, now);
      if (lines.length > 0) {
        changes.push(...lines);
        changedGroups.add(name);
      }
    }
  }

  const beforeEmployees = new Map(before.employees.map((employee) => [employee.subjectId, employee]));
  const afterEmployees = new Map(after.employees.map((employee) => [employee.subjectId, employee]));
  const subjects = [...new Set([...beforeEmployees.keys(), ...afterEmployees.keys()])].sort();
  for (const subjectId of subjects) {
    const was = beforeEmployees.get(subjectId);
    const now = afterEmployees.get(subjectId);
    if (was === undefined && now !== undefined) {
      changes.push(`新增员工 ${subjectId}（${now.name}），组：${now.groups.join("、") || "无"}`);
      affected.add(subjectId);
      continue;
    }
    if (was !== undefined && now === undefined) {
      if (was.status === "active" || was.groups.length > 0 || accountsText(was) !== "") {
        changes.push(`员工 ${subjectId} 不在新策略里：将被停用，并清空组与平台账号（不删除记录）`);
        affected.add(subjectId);
      }
      continue;
    }
    if (was === undefined || now === undefined) {
      continue;
    }
    if (was.name !== now.name) {
      changes.push(`员工 ${subjectId}：姓名改为"${now.name}"`);
    }
    if (was.status !== now.status) {
      changes.push(`员工 ${subjectId}：${now.status === "active" ? "恢复" : "停用"}`);
      affected.add(subjectId);
    }
    for (const line of listDelta("组", was.groups, now.groups)) {
      changes.push(`员工 ${subjectId}：${line}`);
      affected.add(subjectId);
    }
    if (accountsText(was) !== accountsText(now)) {
      changes.push(`员工 ${subjectId}：平台账号从 [${accountsText(was) || "无"}] 改为 [${accountsText(now) || "无"}]`);
      affected.add(subjectId);
    }
  }

  // 组本身变了：组里的人（新旧两边）都受影响
  for (const employee of [...before.employees, ...after.employees]) {
    if (employee.groups.some((group) => changedGroups.has(group))) {
      affected.add(employee.subjectId);
    }
  }

  const capabilities = [
    ...new Set([...before.disabledCapabilities.keys(), ...after.disabledCapabilities.keys()]),
  ].sort();
  for (const capabilityId of capabilities) {
    const was = before.disabledCapabilities.get(capabilityId);
    const now = after.disabledCapabilities.get(capabilityId);
    if (was === undefined && now !== undefined) {
      changes.push(`停用能力 ${capabilityId}（原因：${now}）`);
    } else if (was !== undefined && now === undefined) {
      changes.push(`恢复能力 ${capabilityId}`);
    } else if (was !== now && now !== undefined) {
      changes.push(`能力 ${capabilityId} 的停用原因改为：${now}`);
    }
  }
  if (capabilities.some((id) => before.disabledCapabilities.get(id) !== after.disabledCapabilities.get(id))) {
    // 停用能力对所有在职员工都有影响
    for (const employee of after.employees) {
      if (employee.status === "active") {
        affected.add(employee.subjectId);
      }
    }
  }

  return { changes, affectedSubjects: affected };
}

// ---- 能力目录辅助 ----

/** 契约声明的全部权限点（平台权限点 + 附加权限点），排序去重。 */
export function permissionsOf(contracts: readonly CapabilityContract[]): string[] {
  const set = new Set<string>();
  for (const contract of contracts) {
    set.add(contract.platformPermission);
    for (const grant of contract.additionalGrants) {
      set.add(grant);
    }
  }
  return [...set].sort();
}

/** 契约声明的全部数据维度，排序去重。 */
/**
 * 组表单里要填的数据维度。只算 requires_data_scope=true 的契约：
 * 范围由源系统决定的能力（例如 kf.hospital.search）声明的维度只是说明，Portico 不按它收紧，
 * 放进表单会让管理员以为要在这里配。
 */
export function dimensionsOf(contracts: readonly CapabilityContract[]): string[] {
  return [
    ...new Set(
      contracts.filter((contract) => contract.requiresDataScope).flatMap((contract) => [...contract.scopeDimensions]),
    ),
  ].sort();
}

/** 每个 capability_id 只取最高版本。 */
export function latestContracts(registry: CapabilityRegistry): CapabilityContract[] {
  const ids = [...new Set(registry.all().map((contract) => contract.capabilityId))].sort();
  return ids.map((id) => registry.latest(id)).filter((contract): contract is CapabilityContract => contract !== null);
}

export interface GroupWarning {
  readonly capabilityId: string;
  readonly message: string;
}

/**
 * 矩阵上的标红（设计 §8）：组有权限但没配齐契约要求的数据维度时，
 * 只靠这个组的员工看不到这个能力（或调用时被 fail-closed 拒绝）。
 */
export function groupWarnings(group: PolicyGroupSpec, contracts: readonly CapabilityContract[]): GroupWarning[] {
  const warnings: GroupWarning[] = [];
  for (const contract of contracts) {
    const granted =
      group.permissions.includes(contract.platformPermission) &&
      [...contract.additionalGrants].every((grant) => group.permissions.includes(grant));
    if (!granted || !contract.requiresDataScope) {
      continue;
    }
    const missing = contract.scopeDimensions.filter((dimension) => (group.scope[dimension] ?? []).length === 0);
    if (missing.length > 0) {
      warnings.push({
        capabilityId: contract.capabilityId,
        message: `${contract.capabilityId} 要求数据维度 ${missing.join("、")}，这个组没有配置：只靠这个组，组员看不到或调用会被拒绝`,
      });
    }
  }
  return warnings;
}

// ---- 授权模拟 ----

export type SimulationStage = "discover" | "guard" | "policy" | "input" | "allowed";

export interface SimulationResult {
  readonly allowed: boolean;
  /** 在哪一步被拦下（与网关的顺序一致：发现 → 停用名单 → 权限与范围 → 入参）。 */
  readonly stage: SimulationStage;
  /** 与审计里会写的原因码一致。 */
  readonly reasonCode: string;
  readonly reason: string;
  /** 放行时各维度的生效范围。 */
  readonly scope: Readonly<Record<string, readonly string[]>>;
  readonly notes: readonly string[];
}

/**
 * 按网关的顺序做一遍判断，**不调用适配器、不访问旧系统**（设计 §7）。
 *
 * `params` 为 null 表示"不带入参"：只判断能不能用、范围是什么，跳过入参校验。
 */
export function simulate(
  set: PolicySet,
  registry: CapabilityRegistry,
  orgId: string,
  subjectId: string,
  capabilityId: string,
  params: Readonly<Record<string, unknown>> | null,
): SimulationResult {
  const actor = effectiveActor(set, subjectId, orgId);
  const notes: string[] = [];
  const deny = (stage: SimulationStage, reasonCode: string, reason: string): SimulationResult => ({
    allowed: false,
    stage,
    reasonCode,
    reason,
    scope: {},
    notes,
  });

  const contract = registry.latest(capabilityId);
  if (contract === null || !registry.canDiscover(actor, contract)) {
    return deny(
      "discover",
      AUDIT_REASON_CODES.CAPABILITY_UNAVAILABLE,
      contract === null
        ? "能力不存在"
        : contract.status !== "published"
          ? `能力未发布（契约状态 ${contract.status}）`
          : "该员工没有这个能力的权限点，或没有它要求的任何数据范围",
    );
  }

  const denial = new PolicyGuard(new StaticPolicySource(set)).check(actor, capabilityId);
  if (denial !== null) {
    return deny("guard", denial.reasonCode, denial.message);
  }

  const decision = authorize(actor, contract, params ?? {});
  if (!decision.allowed) {
    return deny("policy", AUDIT_REASON_CODES.FORBIDDEN, decision.reason);
  }

  if (params === null) {
    notes.push("没有填入参：只判断了能不能用与数据范围，没有做入参校验。");
  } else {
    try {
      validateInput(contract, params);
    } catch (error) {
      return deny("input", AUDIT_REASON_CODES.VALIDATION_ERROR, error instanceof Error ? error.message : "入参不合法");
    }
  }
  if (contract.sideEffect !== "none") {
    notes.push("这是写操作：真实调用还需要幂等键（由机器人在员工确认后生成）。");
  }

  const scope: Record<string, string[]> = {};
  for (const [dimension, values] of Object.entries(decision.dataScope)) {
    scope[dimension] = [...values].sort();
  }
  return { allowed: true, stage: "allowed", reasonCode: AUDIT_REASON_CODES.OK, reason: "放行", scope, notes };
}
