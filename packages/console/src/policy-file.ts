/**
 * 策略文件：`pnpm console:import` 的输入、`pnpm console:export` 的输出、policy_snapshots 的内容。
 *
 *     {
 *       "groups": {
 *         "portico-sales-south": {
 *           "description": "华南销售",
 *           "permissions": ["erp.order.read", "crm.customer.write"],
 *           "scope": { "region": ["south-china"], "customer_owner": ["*"] }
 *         }
 *       },
 *       "employees": [
 *         { "subject_id": "U-1001", "name": "张三", "groups": ["portico-sales-south"],
 *           "accounts": { "wecom": "zhangsan" }, "status": "active" }
 *       ],
 *       "disabled_capabilities": { "crm.customer.update_note": "上游维护中" }
 *     }
 *
 * 校验从严：未知字段、重复的工号或平台账号、引用不存在的组，全部拒绝。
 * 错误信息只指出位置，不回显值。
 */
import { isValidGroupName, isValidSubjectId } from "@portico/runtime";

export const PLATFORMS = ["wecom", "dingtalk"] as const;
export type Platform = (typeof PLATFORMS)[number];

export interface PolicyGroupSpec {
  readonly description: string;
  readonly permissions: readonly string[];
  readonly scope: Readonly<Record<string, readonly string[]>>;
}

export interface EmployeeSpec {
  readonly subjectId: string;
  readonly name: string;
  readonly status: "active" | "disabled";
  readonly groups: readonly string[];
  readonly accounts: Readonly<Partial<Record<Platform, string>>>;
}

export interface PolicyFile {
  readonly groups: ReadonlyMap<string, PolicyGroupSpec>;
  readonly employees: readonly EmployeeSpec[];
  readonly disabledCapabilities: ReadonlyMap<string, string>;
}

export class PolicyFileError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`策略文件有 ${String(problems.length)} 处问题：\n- ${problems.join("\n- ")}`);
    this.name = "PolicyFileError";
    this.problems = problems;
  }
}

const PERMISSION = /^[A-Za-z0-9._:-]{1,128}$/;
const DIMENSION = /^[a-z][a-z0-9_]{0,63}$/;
const CAPABILITY_ID = /^[a-z][a-z0-9_.-]{0,127}$/;
const PLATFORM_USER_ID = /^[A-Za-z0-9._@-]{1,128}$/;
const INVISIBLE = /[\p{Cc}\p{Cf}]/u;

/**
 * 不能当组名用的名字（第 10 轮复核 R10-07）：它们在普通对象上会命中原型链，
 * `__proto__` 作为键赋值还会改写原型、在 JSON 序列化时消失，之后每次保存都会报"引用了不存在的组"。
 */
export const RESERVED_GROUP_NAMES: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

export const MAX_EMPLOYEES = 20_000;
export const MAX_GROUPS_IN_FILE = 1_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPlainText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max && !INVISIBLE.test(value);
}

function unknownKeys(value: Record<string, unknown>, allowed: readonly string[], where: string, problems: string[]): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      problems.push(`${where}：未知字段（第 ${String(Object.keys(value).indexOf(key) + 1)} 个键）`);
    }
  }
}

export function parsePolicyFile(input: unknown): PolicyFile {
  const problems: string[] = [];
  if (!isRecord(input)) {
    throw new PolicyFileError(["顶层必须是 JSON 对象"]);
  }
  unknownKeys(input, ["groups", "employees", "disabled_capabilities"], "顶层", problems);

  const groups = new Map<string, PolicyGroupSpec>();
  const rawGroups = input["groups"] ?? {};
  if (!isRecord(rawGroups)) {
    problems.push("groups 必须是对象");
  } else {
    const entries = Object.entries(rawGroups);
    if (entries.length > MAX_GROUPS_IN_FILE) {
      problems.push(`组最多 ${String(MAX_GROUPS_IN_FILE)} 个`);
    }
    entries.forEach(([name, raw], index) => {
      const where = `groups 第 ${String(index + 1)} 个`;
      if (!isValidGroupName(name) || RESERVED_GROUP_NAMES.has(name)) {
        problems.push(`${where}：组名不合规`);
        return;
      }
      if (!isRecord(raw)) {
        problems.push(`${where}：必须是对象`);
        return;
      }
      unknownKeys(raw, ["description", "permissions", "scope"], where, problems);
      const description = raw["description"] ?? "";
      if (!isPlainText(description, 500)) {
        problems.push(`${where}：description 必须是不超过 500 字的文本`);
      }
      const permissions = raw["permissions"] ?? [];
      if (!Array.isArray(permissions) || !permissions.every((item) => typeof item === "string" && PERMISSION.test(item))) {
        problems.push(`${where}：permissions 必须是权限点字符串数组`);
      }
      const scope = Object.create(null) as Record<string, string[]>;
      const rawScope = raw["scope"] ?? {};
      if (!isRecord(rawScope)) {
        problems.push(`${where}：scope 必须是对象`);
      } else {
        for (const [dimension, values] of Object.entries(rawScope)) {
          if (!DIMENSION.test(dimension)) {
            problems.push(`${where}：scope 的维度名不合规`);
            continue;
          }
          if (
            !Array.isArray(values) ||
            values.length === 0 ||
            values.length > 1000 ||
            !values.every((value) => isPlainText(value, 128) && value !== "")
          ) {
            problems.push(`${where}：scope.${dimension} 必须是非空的字符串数组`);
            continue;
          }
          scope[dimension] = [...new Set(values as string[])].sort();
        }
      }
      groups.set(name, {
        description: typeof description === "string" ? description : "",
        permissions: Array.isArray(permissions) ? [...new Set(permissions as string[])].sort() : [],
        scope,
      });
    });
  }

  const employees: EmployeeSpec[] = [];
  const rawEmployees = input["employees"] ?? [];
  const seenSubjects = new Set<string>();
  const seenAccounts = new Set<string>();
  if (!Array.isArray(rawEmployees)) {
    problems.push("employees 必须是数组");
  } else {
    if (rawEmployees.length > MAX_EMPLOYEES) {
      problems.push(`员工最多 ${String(MAX_EMPLOYEES)} 人`);
    }
    rawEmployees.forEach((raw: unknown, index) => {
      const where = `employees 第 ${String(index + 1)} 个`;
      if (!isRecord(raw)) {
        problems.push(`${where}：必须是对象`);
        return;
      }
      unknownKeys(raw, ["subject_id", "name", "status", "groups", "accounts"], where, problems);
      const subjectId = raw["subject_id"];
      if (!isValidSubjectId(subjectId)) {
        problems.push(`${where}：subject_id 不合规`);
        return;
      }
      if (seenSubjects.has(subjectId)) {
        problems.push(`${where}：工号重复`);
        return;
      }
      seenSubjects.add(subjectId);
      const name = raw["name"] ?? subjectId;
      if (!isPlainText(name, 128) || name === "") {
        problems.push(`${where}：name 必须是 1–128 字的文本`);
      }
      const status = raw["status"] ?? "active";
      if (status !== "active" && status !== "disabled") {
        problems.push(`${where}：status 只能是 active 或 disabled`);
      }
      const memberOf = raw["groups"] ?? [];
      if (!Array.isArray(memberOf) || !memberOf.every((group) => typeof group === "string")) {
        problems.push(`${where}：groups 必须是组名字符串数组`);
      } else {
        for (const group of memberOf) {
          if (!groups.has(group)) {
            problems.push(`${where}：引用了不存在的组`);
          }
        }
      }
      const accounts: Partial<Record<Platform, string>> = {};
      const rawAccounts = raw["accounts"] ?? {};
      if (!isRecord(rawAccounts)) {
        problems.push(`${where}：accounts 必须是对象`);
      } else {
        for (const [platform, userId] of Object.entries(rawAccounts)) {
          if (!(PLATFORMS as readonly string[]).includes(platform)) {
            problems.push(`${where}：accounts 只支持 wecom、dingtalk`);
            continue;
          }
          if (typeof userId !== "string" || !PLATFORM_USER_ID.test(userId)) {
            problems.push(`${where}：accounts.${platform} 不合规`);
            continue;
          }
          const key = `${platform}:${userId}`;
          if (seenAccounts.has(key)) {
            problems.push(`${where}：accounts.${platform} 与其他员工重复`);
            continue;
          }
          seenAccounts.add(key);
          accounts[platform as Platform] = userId;
        }
      }
      employees.push({
        subjectId,
        name: typeof name === "string" && name !== "" ? name : subjectId,
        status: status === "disabled" ? "disabled" : "active",
        groups: Array.isArray(memberOf) ? [...new Set(memberOf as string[])].sort() : [],
        accounts,
      });
    });
  }

  const disabledCapabilities = new Map<string, string>();
  const rawDisabled = input["disabled_capabilities"] ?? {};
  if (!isRecord(rawDisabled)) {
    problems.push("disabled_capabilities 必须是对象");
  } else {
    Object.entries(rawDisabled).forEach(([capabilityId, reason], index) => {
      const where = `disabled_capabilities 第 ${String(index + 1)} 个`;
      if (!CAPABILITY_ID.test(capabilityId)) {
        problems.push(`${where}：能力 ID 不合规`);
        return;
      }
      if (!isPlainText(reason, 200) || reason === "") {
        problems.push(`${where}：原因必须是 1–200 字的文本`);
        return;
      }
      disabledCapabilities.set(capabilityId, reason);
    });
  }

  if (problems.length > 0) {
    throw new PolicyFileError(problems);
  }
  return {
    groups,
    employees: [...employees].sort((left, right) => (left.subjectId < right.subjectId ? -1 : 1)),
    disabledCapabilities,
  };
}

/** 规范化后的 JSON（键有序），用于快照与导出。 */
export function policyFileToJson(policy: PolicyFile): Record<string, unknown> {
  // null 原型：组名、维度名、能力 ID 都来自外部，不能让它们碰到原型链
  const groups = Object.create(null) as Record<string, unknown>;
  for (const name of [...policy.groups.keys()].sort()) {
    const group = policy.groups.get(name);
    if (group === undefined) {
      continue;
    }
    const scope = Object.create(null) as Record<string, readonly string[]>;
    for (const dimension of Object.keys(group.scope).sort()) {
      scope[dimension] = group.scope[dimension] ?? [];
    }
    groups[name] = { description: group.description, permissions: group.permissions, scope };
  }
  const disabled = Object.create(null) as Record<string, string>;
  for (const id of [...policy.disabledCapabilities.keys()].sort()) {
    disabled[id] = policy.disabledCapabilities.get(id) ?? "";
  }
  return {
    groups,
    employees: policy.employees.map((employee) => {
      const accounts = Object.create(null) as Record<string, string>;
      for (const platform of PLATFORMS) {
        const userId = employee.accounts[platform];
        if (userId !== undefined) {
          accounts[platform] = userId;
        }
      }
      return {
        subject_id: employee.subjectId,
        name: employee.name,
        status: employee.status,
        groups: employee.groups,
        accounts,
      };
    }),
    disabled_capabilities: disabled,
  };
}
