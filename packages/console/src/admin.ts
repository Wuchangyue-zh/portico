/**
 * C3 的管理路由：员工、组与权限矩阵、能力停用、授权模拟、版本回滚、Console 操作记录。
 *
 * 写操作一律两步：表单提交 → 生成草稿（显示差异与受影响人数）→ 确认后 {@link replacePolicy} 写库。
 * 表单带编辑时的版本号；生成草稿和确认时都检查版本，别人改过就拒绝（不覆盖）。
 */
import type { IncomingMessage, ServerResponse } from "node:http";

import type { CapabilityRegistry } from "@portico/runtime";

import {
  adminEventsPage,
  capabilitiesPage,
  draftPage,
  employeeForm,
  employeesPage,
  groupForm,
  groupsPage,
  historyPage,
  simulatePage,
} from "./admin-pages.ts";
import { consumerBanner } from "./consumers.ts";
import { DraftStore } from "./drafts.ts";
import type { SafeHtml } from "./html.ts";
import { messagePage } from "./pages.ts";
import type { Viewer } from "./pages.ts";
import { PolicyConflictError, listSnapshots, readPolicy, readSnapshot, replacePolicy } from "./policy-admin.ts";
import type { EmployeeSpec, PolicyFile, PolicyGroupSpec } from "./policy-file.ts";
import { PolicyFileError, parsePolicyFile, policyFileToJson } from "./policy-file.ts";
import { diffPolicy, dimensionsOf, latestContracts, permissionsOf, policyFileToSet, simulate } from "./policy-model.ts";
import type { SimulationResult } from "./policy-model.ts";
import type { ConsoleRole, ConsoleStore, Session } from "./store.ts";
import { hashToken } from "./tokens.ts";

export interface AdminAuth {
  readonly sessionId: string;
  readonly session: Session;
  readonly roles: readonly ConsoleRole[];
}

/** server.ts 提供的辅助函数。 */
export interface AdminHelpers {
  requireAnyRole(
    request: IncomingMessage,
    response: ServerResponse,
    roles: readonly ConsoleRole[],
  ): Promise<{ auth: AdminAuth; viewer: Viewer } | null>;
  /** 读表单并校验 CSRF。失败时已经写好 403 响应，返回 null。 */
  readCheckedForm(request: IncomingMessage, response: ServerResponse, auth: AdminAuth): Promise<URLSearchParams | null>;
  page(response: ServerResponse, status: number, content: SafeHtml): void;
  redirect(response: ServerResponse, location: string): void;
  now(): Date;
}

export interface AdminRoutes {
  /** 处理了就返回 true。 */
  handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean>;
}

const MAX_PARAMS_JSON = 4096;

function single(form: URLSearchParams, name: string): string {
  const values = form.getAll(name);
  return values.length === 1 ? (values[0] ?? "").trim() : "";
}

function baseOf(form: URLSearchParams): number | null {
  const text = single(form, "base");
  return /^\d{1,15}$/.test(text) ? Number(text) : null;
}

function cloneWith(policy: PolicyFile, changes: Partial<PolicyFile>): PolicyFile {
  return { ...policy, ...changes };
}

/** 已有员工里平台账号变了的工号。 */
export function accountChanges(before: PolicyFile, after: PolicyFile): string[] {
  const afterBySubject = new Map(after.employees.map((employee) => [employee.subjectId, employee]));
  const changed: string[] = [];
  for (const employee of before.employees) {
    const next = afterBySubject.get(employee.subjectId);
    const nextAccounts = next?.accounts ?? {};
    for (const platform of ["wecom", "dingtalk"] as const) {
      // 目标里没有这个员工 = 停用并清空账号，那是 replacePolicy 的既定语义，不算"改成别人的"
      if (next !== undefined && employee.accounts[platform] !== nextAccounts[platform]) {
        changed.push(employee.subjectId);
        break;
      }
    }
  }
  return changed;
}

function splitValues(text: string): string[] {
  return [...new Set(text.split(/[\r\n,]+/).map((value) => value.trim()).filter((value) => value !== ""))].sort();
}

export function createAdminRoutes(options: {
  readonly store: ConsoleStore;
  readonly registry: CapabilityRegistry;
  readonly helpers: AdminHelpers;
  readonly drafts?: DraftStore;
}): AdminRoutes {
  const { store, registry, helpers } = options;
  const pool = store.pool;
  const drafts = options.drafts ?? new DraftStore();

  const contracts = (): ReturnType<typeof latestContracts> => latestContracts(registry);

  /**
   * 角色校验，再在页面顶部附上策略使用方的状态（R10-09）。状态读不出来不影响页面本身。
   */
  const requireWithBanner = async (
    request: IncomingMessage,
    response: ServerResponse,
    roles: readonly ConsoleRole[],
  ): Promise<{ auth: AdminAuth; viewer: Viewer } | null> => {
    const allowed = await helpers.requireAnyRole(request, response, roles);
    if (allowed === null) {
      return null;
    }
    try {
      const status = await store.consumerStatus(allowed.auth.session.orgId);
      return { ...allowed, viewer: { ...allowed.viewer, banner: consumerBanner(status) } };
    } catch {
      return allowed;
    }
  };

  /** 矩阵的列：契约声明的权限点 + 库里已有但契约没声明的（不让它们在页面上"消失"）。 */
  const matrixPermissions = (policy: PolicyFile): string[] => {
    const set = new Set(permissionsOf(contracts()));
    for (const group of policy.groups.values()) {
      for (const permission of group.permissions) {
        set.add(permission);
      }
    }
    return [...set].sort();
  };

  const conflict = (response: ServerResponse, viewer: Viewer, back: string, error: PolicyConflictError): void => {
    helpers.page(
      response,
      409,
      messagePage("保存被拒绝", `${error.message}（返回：${back}）`, viewer),
    );
  };

  /** 按表单里的版本号读策略；版本不一致直接拒绝。 */
  const loadForEdit = async (
    response: ServerResponse,
    viewer: Viewer,
    orgId: string,
    base: number | null,
    back: string,
  ): Promise<{ revision: number; policy: PolicyFile } | null> => {
    const current = await readPolicy(pool, orgId);
    if (base === null || base !== current.revision) {
      conflict(response, viewer, back, new PolicyConflictError(base ?? -1, current.revision));
      return null;
    }
    return current;
  };

  /** 校验目标策略并生成草稿，跳到预览页。校验失败返回问题列表。 */
  const propose = (
    response: ServerResponse,
    auth: AdminAuth,
    base: { revision: number; policy: PolicyFile },
    target: PolicyFile,
    title: string,
    action: string,
    returnTo: string,
  ): readonly string[] | null => {
    let checked: PolicyFile;
    try {
      checked = parsePolicyFile(policyFileToJson(target));
    } catch (error) {
      return error instanceof PolicyFileError ? error.problems : ["改动不合规"];
    }
    // R10-08 的总闸：除了回滚，任何页面操作都不能改已有员工的平台账号
    if (action !== "policy.rollback") {
      const changed = accountChanges(base.policy, checked);
      if (changed.length > 0) {
        return [`页面上不能修改已有员工的平台账号（${changed.join("、")}）。请在服务器上用 pnpm console:account。`];
      }
    }
    const draft = drafts.create(
      {
        sessionHash: hashToken(auth.sessionId),
        orgId: auth.session.orgId,
        title,
        action,
        baseRevision: base.revision,
        target: checked,
        diff: diffPolicy(base.policy, checked),
        returnTo,
      },
      helpers.now().getTime(),
    );
    helpers.redirect(response, `/changes/${draft.id}`);
    return null;
  };

  // ---- 员工 ----

  const employees = async (request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> => {
    const allowed = await requireWithBanner(request, response, ["admin"]);
    if (allowed === null) {
      return;
    }
    const orgId = allowed.auth.session.orgId;
    const { revision, policy } = await readPolicy(pool, orgId);
    const query = url.searchParams.get("q") ?? "";
    helpers.page(
      response,
      200,
      employeesPage(allowed.viewer, revision, policy, policyFileToSet(policy, revision), orgId, query.slice(0, 128)),
    );
  };

  const employeeEdit = async (request: IncomingMessage, response: ServerResponse, subjectId: string | null): Promise<void> => {
    const allowed = await requireWithBanner(request, response, ["admin"]);
    if (allowed === null) {
      return;
    }
    const { revision, policy } = await readPolicy(pool, allowed.auth.session.orgId);
    if (subjectId === null) {
      helpers.page(response, 200, employeeForm(allowed.viewer, revision, policy, null));
      return;
    }
    const employee = policy.employees.find((item) => item.subjectId === subjectId);
    if (employee === undefined) {
      helpers.page(response, 404, messagePage("找不到", "没有这个员工。", allowed.viewer));
      return;
    }
    helpers.page(response, 200, employeeForm(allowed.viewer, revision, policy, employee));
  };

  const employeeSave = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const allowed = await requireWithBanner(request, response, ["admin"]);
    if (allowed === null) {
      return;
    }
    const form = await helpers.readCheckedForm(request, response, allowed.auth);
    if (form === null) {
      return;
    }
    const base = await loadForEdit(response, allowed.viewer, allowed.auth.session.orgId, baseOf(form), "/employees");
    if (base === null) {
      return;
    }
    const isNew = single(form, "mode") === "new";
    const subjectId = single(form, "subject_id");
    const exists = base.policy.employees.some((employee) => employee.subjectId === subjectId);
    // R10-08：已有员工的平台账号不能在页面上改（改成自己的 userid 就能用机器人冒充他）。
    // 编辑时一律沿用库里的账号；改账号只能在服务器上用 pnpm console:account。
    const existingEmployee = base.policy.employees.find((employee) => employee.subjectId === subjectId);
    const accounts: Record<string, string> = {};
    if (isNew) {
      for (const platform of ["wecom", "dingtalk"] as const) {
        const value = single(form, platform);
        if (value !== "") {
          accounts[platform] = value;
        }
      }
    } else {
      for (const platform of ["wecom", "dingtalk"] as const) {
        const value = existingEmployee?.accounts[platform];
        if (value !== undefined) {
          accounts[platform] = value;
        }
      }
    }
    const raw = {
      subject_id: subjectId,
      name: single(form, "name"),
      status: single(form, "status") === "disabled" ? "disabled" : "active",
      groups: form.getAll("groups"),
      accounts,
    };
    const errors: string[] = [];
    if (isNew && exists) {
      errors.push("这个工号已经存在，请到列表里编辑");
    }
    if (!isNew && !exists) {
      errors.push("员工不存在");
    }

    let parsed: EmployeeSpec | null = null;
    if (errors.length === 0) {
      try {
        // 先单独校验这一条，错误信息只针对这个员工
        const one = parsePolicyFile({
          groups: Object.fromEntries([...base.policy.groups.keys()].map((name) => [name, {}])),
          employees: [raw],
        });
        parsed = one.employees[0] ?? null;
      } catch (error) {
        errors.push(...(error instanceof PolicyFileError ? error.problems : ["员工信息不合规"]));
      }
    }
    const fallback: EmployeeSpec = {
      subjectId,
      name: raw.name,
      status: raw.status === "disabled" ? "disabled" : "active",
      groups: raw.groups,
      accounts,
    };
    if (parsed === null) {
      helpers.page(response, 400, employeeForm(allowed.viewer, base.revision, base.policy, fallback, errors));
      return;
    }
    const employee = parsed;
    const target = cloneWith(base.policy, {
      employees: isNew
        ? [...base.policy.employees, employee]
        : base.policy.employees.map((item) => (item.subjectId === subjectId ? employee : item)),
    });
    const problems = propose(
      response,
      allowed.auth,
      base,
      target,
      isNew ? `新增员工 ${subjectId}` : `修改员工 ${subjectId}`,
      isNew ? "policy.employee_create" : "policy.employee_update",
      "/employees",
    );
    if (problems !== null) {
      helpers.page(response, 400, employeeForm(allowed.viewer, base.revision, base.policy, fallback, problems));
    }
  };

  // ---- 组 ----

  const groups = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const allowed = await requireWithBanner(request, response, ["admin"]);
    if (allowed === null) {
      return;
    }
    const { revision, policy } = await readPolicy(pool, allowed.auth.session.orgId);
    helpers.page(response, 200, groupsPage(allowed.viewer, revision, policy, matrixPermissions(policy), contracts()));
  };

  const matrixSave = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const allowed = await requireWithBanner(request, response, ["admin"]);
    if (allowed === null) {
      return;
    }
    const form = await helpers.readCheckedForm(request, response, allowed.auth);
    if (form === null) {
      return;
    }
    const base = await loadForEdit(response, allowed.viewer, allowed.auth.session.orgId, baseOf(form), "/groups");
    if (base === null) {
      return;
    }
    // 行列顺序与页面一致：版本号相同，推导结果就相同
    const names = [...base.policy.groups.keys()].sort();
    const permissions = matrixPermissions(base.policy);
    const granted = new Map<string, Set<string>>(names.map((name) => [name, new Set<string>()]));
    for (const cell of form.getAll("perm")) {
      const match = /^(\d{1,5}):(\d{1,5})$/.exec(cell);
      const name = match === null ? undefined : names[Number(match[1])];
      const permission = match === null ? undefined : permissions[Number(match[2])];
      if (name === undefined || permission === undefined) {
        helpers.page(response, 400, messagePage("参数错误", "矩阵数据不完整，请重新打开页面。", allowed.viewer));
        return;
      }
      granted.get(name)?.add(permission);
    }
    const nextGroups = new Map<string, PolicyGroupSpec>();
    for (const name of names) {
      const group = base.policy.groups.get(name);
      if (group !== undefined) {
        nextGroups.set(name, { ...group, permissions: [...(granted.get(name) ?? [])].sort() });
      }
    }
    const problems = propose(
      response,
      allowed.auth,
      base,
      cloneWith(base.policy, { groups: nextGroups }),
      "修改组权限",
      "policy.matrix_update",
      "/groups",
    );
    if (problems !== null) {
      helpers.page(response, 400, messagePage("改动不合规", problems.join("；"), allowed.viewer));
    }
  };

  const groupEdit = async (request: IncomingMessage, response: ServerResponse, name: string | null): Promise<void> => {
    const allowed = await requireWithBanner(request, response, ["admin"]);
    if (allowed === null) {
      return;
    }
    const { revision, policy } = await readPolicy(pool, allowed.auth.session.orgId);
    const dimensions = dimensionsOf(contracts());
    if (name === null) {
      helpers.page(response, 200, groupForm(allowed.viewer, revision, null, null, dimensions, 0));
      return;
    }
    const group = policy.groups.get(name);
    if (group === undefined) {
      helpers.page(response, 404, messagePage("找不到", "没有这个组。", allowed.viewer));
      return;
    }
    const members = policy.employees.filter((employee) => employee.groups.includes(name)).length;
    helpers.page(response, 200, groupForm(allowed.viewer, revision, name, group, dimensions, members));
  };

  const groupSave = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const allowed = await requireWithBanner(request, response, ["admin"]);
    if (allowed === null) {
      return;
    }
    const form = await helpers.readCheckedForm(request, response, allowed.auth);
    if (form === null) {
      return;
    }
    const base = await loadForEdit(response, allowed.viewer, allowed.auth.session.orgId, baseOf(form), "/groups");
    if (base === null) {
      return;
    }
    const isNew = single(form, "mode") === "new";
    const name = single(form, "name");
    const existing = base.policy.groups.get(name);
    const dimensions = [...new Set([...dimensionsOf(contracts()), ...Object.keys(existing?.scope ?? {})])].sort();
    const scope: Record<string, string[]> = {};
    for (const dimension of dimensions) {
      const values = splitValues(form.getAll(`scope_${dimension}`).join("\n"));
      if (values.length > 0) {
        scope[dimension] = values;
      }
    }
    const group: PolicyGroupSpec = {
      description: single(form, "description"),
      permissions: existing?.permissions ?? [],
      scope,
    };
    const errors: string[] = [];
    if (isNew && existing !== undefined) {
      errors.push("这个组名已经存在");
    }
    if (!isNew && existing === undefined) {
      errors.push("组不存在");
    }
    if (errors.length > 0) {
      helpers.page(response, 400, groupForm(allowed.viewer, base.revision, isNew ? null : name, group, dimensions, 0, errors));
      return;
    }
    const nextGroups = new Map(base.policy.groups);
    nextGroups.set(name, group);
    const problems = propose(
      response,
      allowed.auth,
      base,
      cloneWith(base.policy, { groups: nextGroups }),
      isNew ? `新建组 ${name}` : `修改组 ${name}`,
      isNew ? "policy.group_create" : "policy.group_update",
      "/groups",
    );
    if (problems !== null) {
      helpers.page(response, 400, groupForm(allowed.viewer, base.revision, isNew ? null : name, group, dimensions, 0, problems));
    }
  };

  const groupDelete = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const allowed = await requireWithBanner(request, response, ["admin"]);
    if (allowed === null) {
      return;
    }
    const form = await helpers.readCheckedForm(request, response, allowed.auth);
    if (form === null) {
      return;
    }
    const base = await loadForEdit(response, allowed.viewer, allowed.auth.session.orgId, baseOf(form), "/groups");
    if (base === null) {
      return;
    }
    const name = single(form, "name");
    if (!base.policy.groups.has(name)) {
      helpers.page(response, 404, messagePage("找不到", "没有这个组。", allowed.viewer));
      return;
    }
    const nextGroups = new Map(base.policy.groups);
    nextGroups.delete(name);
    const target = cloneWith(base.policy, {
      groups: nextGroups,
      employees: base.policy.employees.map((employee) => ({
        ...employee,
        groups: employee.groups.filter((group) => group !== name),
      })),
    });
    const problems = propose(response, allowed.auth, base, target, `删除组 ${name}`, "policy.group_delete", "/groups");
    if (problems !== null) {
      helpers.page(response, 400, messagePage("改动不合规", problems.join("；"), allowed.viewer));
    }
  };

  // ---- 能力 ----

  const capabilities = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const allowed = await requireWithBanner(request, response, ["admin", "auditor"]);
    if (allowed === null) {
      return;
    }
    const { revision, policy } = await readPolicy(pool, allowed.auth.session.orgId);
    helpers.page(response, 200, capabilitiesPage(allowed.viewer, revision, contracts(), policy.disabledCapabilities));
  };

  const capabilityToggle = async (request: IncomingMessage, response: ServerResponse, disable: boolean): Promise<void> => {
    const allowed = await requireWithBanner(request, response, ["admin"]);
    if (allowed === null) {
      return;
    }
    const form = await helpers.readCheckedForm(request, response, allowed.auth);
    if (form === null) {
      return;
    }
    const base = await loadForEdit(response, allowed.viewer, allowed.auth.session.orgId, baseOf(form), "/capabilities");
    if (base === null) {
      return;
    }
    const capabilityId = single(form, "capability");
    if (registry.latest(capabilityId) === null) {
      helpers.page(response, 404, messagePage("找不到", "没有这个能力。", allowed.viewer));
      return;
    }
    const disabled = new Map(base.policy.disabledCapabilities);
    if (disable) {
      const reason = single(form, "reason");
      if (reason === "") {
        helpers.page(response, 400, messagePage("缺少原因", "停用能力必须填写原因。", allowed.viewer));
        return;
      }
      disabled.set(capabilityId, reason);
    } else {
      disabled.delete(capabilityId);
    }
    const problems = propose(
      response,
      allowed.auth,
      base,
      cloneWith(base.policy, { disabledCapabilities: disabled }),
      `${disable ? "停用" : "恢复"}能力 ${capabilityId}`,
      disable ? "policy.capability_disable" : "policy.capability_enable",
      "/capabilities",
    );
    if (problems !== null) {
      helpers.page(response, 400, messagePage("改动不合规", problems.join("；"), allowed.viewer));
    }
  };

  // ---- 草稿 ----

  const draftShow = async (request: IncomingMessage, response: ServerResponse, id: string): Promise<void> => {
    const allowed = await requireWithBanner(request, response, ["admin"]);
    if (allowed === null) {
      return;
    }
    const draft = drafts.get(id, hashToken(allowed.auth.sessionId), helpers.now().getTime());
    if (draft === null) {
      helpers.page(response, 404, messagePage("找不到", "这份改动不存在、已过期（10 分钟），或已处理。", allowed.viewer));
      return;
    }
    helpers.page(response, 200, draftPage(allowed.viewer, draft));
  };

  const draftFinish = async (
    request: IncomingMessage,
    response: ServerResponse,
    id: string,
    apply: boolean,
  ): Promise<void> => {
    const allowed = await requireWithBanner(request, response, ["admin"]);
    if (allowed === null) {
      return;
    }
    const form = await helpers.readCheckedForm(request, response, allowed.auth);
    if (form === null) {
      return;
    }
    const draft = drafts.take(id, hashToken(allowed.auth.sessionId), helpers.now().getTime());
    if (draft === null) {
      helpers.page(response, 404, messagePage("找不到", "这份改动不存在、已过期（10 分钟），或已处理。", allowed.viewer));
      return;
    }
    if (!apply) {
      helpers.redirect(response, draft.returnTo);
      return;
    }
    try {
      await replacePolicy(
        pool,
        draft.orgId,
        draft.target,
        draft.baseRevision,
        allowed.auth.session.subjectId,
        helpers.now(),
        draft.action,
        { title: draft.title },
      );
    } catch (error) {
      if (error instanceof PolicyConflictError) {
        conflict(response, allowed.viewer, draft.returnTo, error);
        return;
      }
      throw error;
    }
    helpers.redirect(response, draft.returnTo);
  };

  // ---- 授权模拟 ----

  const simulation = async (request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> => {
    const allowed = await requireWithBanner(request, response, ["admin"]);
    if (allowed === null) {
      return;
    }
    const orgId = allowed.auth.session.orgId;
    const { revision, policy } = await readPolicy(pool, orgId);
    const set = policyFileToSet(policy, revision);
    const list = contracts();
    const subject = (url.searchParams.get("subject") ?? "").trim();
    const capability = (url.searchParams.get("capability") ?? "").trim();
    const paramsText = (url.searchParams.get("params") ?? "").trim();
    const input = { subject, capability: capability === "" ? (list[0]?.capabilityId ?? "") : capability, params: paramsText };
    const errors: string[] = [];

    let params: Record<string, unknown> | null = null;
    if (paramsText !== "") {
      if (paramsText.length > MAX_PARAMS_JSON) {
        errors.push(`入参最多 ${String(MAX_PARAMS_JSON)} 个字符`);
      } else {
        try {
          const parsed: unknown = JSON.parse(paramsText);
          if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
            params = Object.assign(Object.create(null) as Record<string, unknown>, parsed);
          } else {
            errors.push("入参必须是 JSON 对象");
          }
        } catch {
          errors.push("入参不是合法的 JSON");
        }
      }
    }

    let result: SimulationResult | null = null;
    let everyone: { subjectId: string; name: string; result: SimulationResult }[] | null = null;
    const submitted = url.searchParams.has("capability");
    if (submitted && errors.length === 0) {
      if (registry.latest(input.capability) === null) {
        errors.push("没有这个能力");
      } else if (subject === "") {
        everyone = policy.employees
          .filter((employee) => employee.status === "active")
          .map((employee) => ({
            subjectId: employee.subjectId,
            name: employee.name,
            result: simulate(set, registry, orgId, employee.subjectId, input.capability, params),
          }));
      } else {
        result = simulate(set, registry, orgId, subject, input.capability, params);
      }
    }
    helpers.page(
      response,
      errors.length > 0 ? 400 : 200,
      simulatePage(allowed.viewer, revision, policy, list, input, result, everyone, errors),
    );
  };

  // ---- 版本与回滚 ----

  const history = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const allowed = await requireWithBanner(request, response, ["admin"]);
    if (allowed === null) {
      return;
    }
    const orgId = allowed.auth.session.orgId;
    const { revision } = await readPolicy(pool, orgId);
    helpers.page(response, 200, historyPage(allowed.viewer, revision, await listSnapshots(pool, orgId)));
  };

  const rollback = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const allowed = await requireWithBanner(request, response, ["admin"]);
    if (allowed === null) {
      return;
    }
    const form = await helpers.readCheckedForm(request, response, allowed.auth);
    if (form === null) {
      return;
    }
    const orgId = allowed.auth.session.orgId;
    const base = await loadForEdit(response, allowed.viewer, orgId, baseOf(form), "/history");
    if (base === null) {
      return;
    }
    const revisionText = single(form, "revision");
    const snapshot = /^\d{1,15}$/.test(revisionText) ? await readSnapshot(pool, orgId, Number(revisionText)) : null;
    if (snapshot === null) {
      helpers.page(response, 404, messagePage("找不到", "没有这个版本的快照。", allowed.viewer));
      return;
    }
    const problems = propose(
      response,
      allowed.auth,
      base,
      snapshot,
      `回滚到版本 ${revisionText}`,
      "policy.rollback",
      "/history",
    );
    if (problems !== null) {
      helpers.page(response, 400, messagePage("快照不合规", problems.join("；"), allowed.viewer));
    }
  };

  // ---- Console 操作记录 ----

  const adminEvents = async (request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> => {
    const allowed = await requireWithBanner(request, response, ["auditor"]);
    if (allowed === null) {
      return;
    }
    const action = (url.searchParams.get("action") ?? "").trim();
    const valid = action === "" || /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(action);
    const events = valid
      ? await store.listAdminEvents(allowed.auth.session.orgId, 200, action === "" ? undefined : action)
      : [];
    helpers.page(response, valid ? 200 : 400, adminEventsPage(allowed.viewer, events, action.slice(0, 64)));
  };

  const decodeSegment = (path: string, prefix: string): string | null => {
    try {
      const value = decodeURIComponent(path.slice(prefix.length));
      return value === "" || value.includes("/") ? null : value;
    } catch {
      return null;
    }
  };

  return {
    handle: async (request, response, url): Promise<boolean> => {
      const method = request.method ?? "GET";
      const path = url.pathname;
      if (method === "GET") {
        if (path === "/employees") {
          await employees(request, response, url);
          return true;
        }
        if (path === "/employees/new") {
          await employeeEdit(request, response, null);
          return true;
        }
        if (path.startsWith("/employees/")) {
          const id = decodeSegment(path, "/employees/");
          if (id !== null) {
            await employeeEdit(request, response, id);
            return true;
          }
        }
        if (path === "/groups") {
          await groups(request, response);
          return true;
        }
        if (path === "/groups/new") {
          await groupEdit(request, response, null);
          return true;
        }
        if (path.startsWith("/groups/")) {
          const name = decodeSegment(path, "/groups/");
          if (name !== null) {
            await groupEdit(request, response, name);
            return true;
          }
        }
        if (path === "/capabilities") {
          await capabilities(request, response);
          return true;
        }
        if (path === "/simulate") {
          await simulation(request, response, url);
          return true;
        }
        if (path === "/history") {
          await history(request, response);
          return true;
        }
        if (path === "/admin-events") {
          await adminEvents(request, response, url);
          return true;
        }
        const draft = /^\/changes\/([A-Za-z0-9_-]{43})$/.exec(path);
        if (draft !== null) {
          await draftShow(request, response, draft[1] ?? "");
          return true;
        }
        return false;
      }
      if (method === "POST") {
        switch (path) {
          case "/employees/save":
            await employeeSave(request, response);
            return true;
          case "/groups/matrix":
            await matrixSave(request, response);
            return true;
          case "/groups/save":
            await groupSave(request, response);
            return true;
          case "/groups/delete":
            await groupDelete(request, response);
            return true;
          case "/capabilities/disable":
            await capabilityToggle(request, response, true);
            return true;
          case "/capabilities/enable":
            await capabilityToggle(request, response, false);
            return true;
          case "/history/rollback":
            await rollback(request, response);
            return true;
          default:
            break;
        }
        const draft = /^\/changes\/([A-Za-z0-9_-]{43})\/(apply|cancel)$/.exec(path);
        if (draft !== null) {
          await draftFinish(request, response, draft[1] ?? "", draft[2] === "apply");
          return true;
        }
      }
      return false;
    },
  };
}
