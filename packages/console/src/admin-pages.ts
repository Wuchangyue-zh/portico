/**
 * C3 的管理页面（服务端渲染）。只用 {@link html} 拼，插值一律转义。
 *
 * 所有写操作的表单都带 CSRF 令牌和编辑时的版本号（base），提交后先生成草稿，
 * 由 {@link draftPage} 显示差异，确认后才写库。
 */
import type { CapabilityContract } from "@portico/contract";
import type { PolicySet } from "@portico/runtime";

import type { PolicyDraft } from "./drafts.ts";
import { shanghaiDateTime } from "./filter.ts";
import type { HtmlValue, SafeHtml } from "./html.ts";
import { html } from "./html.ts";
import { layout } from "./pages.ts";
import type { Viewer } from "./pages.ts";
import type { EmployeeSpec, PolicyFile, PolicyGroupSpec } from "./policy-file.ts";
import { PLATFORMS } from "./policy-file.ts";
import type { GroupWarning, SimulationResult } from "./policy-model.ts";
import { effectiveActor, groupWarnings } from "./policy-model.ts";
import type { AdminEventRow } from "./store.ts";

function csrfField(viewer: Viewer): SafeHtml {
  return html`<input type="hidden" name="csrf" value="${viewer.csrfToken ?? ""}">`;
}

function baseField(revision: number): SafeHtml {
  return html`<input type="hidden" name="base" value="${revision}">`;
}

function errorList(errors: readonly string[]): HtmlValue {
  return errors.length === 0 ? "" : html`<ul class="error">${errors.map((error) => html`<li>${error}</li>`)}</ul>`;
}

function statusLabel(status: string): string {
  return status === "active" ? "在职" : "已停用";
}

function scopeText(scope: Readonly<Record<string, readonly string[]>>): string {
  const parts = Object.keys(scope)
    .sort()
    .map((dimension) => `${dimension}=${(scope[dimension] ?? []).join("|")}`);
  return parts.length === 0 ? "（无）" : parts.join("；");
}

// ---- 员工 ----

export function employeesPage(
  viewer: Viewer,
  revision: number,
  policy: PolicyFile,
  set: PolicySet,
  orgId: string,
  query: string,
): SafeHtml {
  const needle = query.trim().toLowerCase();
  const rows = policy.employees.filter((employee) => {
    if (needle === "") {
      return true;
    }
    const haystack = [employee.subjectId, employee.name, ...Object.values(employee.accounts)].join(" ").toLowerCase();
    return haystack.includes(needle);
  });
  return layout(
    "员工",
    viewer,
    html`<form method="get" action="/employees" class="filters">
  <label>搜索（工号、姓名、平台账号） <input name="q" value="${query}" maxlength="128"></label>
  <button type="submit">搜索</button>
  <a href="/employees/new">新增员工</a>
</form>
<p class="muted">策略版本 ${revision}，共 ${policy.employees.length} 人${needle === "" ? "" : `，匹配 ${String(rows.length)} 人`}。员工不能删除，只能停用。</p>
<table>
<thead><tr><th>工号</th><th>姓名</th><th>状态</th><th>平台账号</th><th>所属组</th><th>实际权限</th><th>实际数据范围</th><th></th></tr></thead>
<tbody>
${rows.map((employee) => {
  const actor = effectiveActor(set, employee.subjectId, orgId);
  const scope: Record<string, string[]> = {};
  for (const [dimension, values] of Object.entries(actor.scope)) {
    scope[dimension] = [...values].sort();
  }
  return html`<tr class="${employee.status === "active" ? "" : "deny"}">
  <td>${employee.subjectId}</td>
  <td>${employee.name}</td>
  <td>${statusLabel(employee.status)}</td>
  <td>${PLATFORMS.map((platform) => (employee.accounts[platform] === undefined ? "" : html`<div>${platform}: ${employee.accounts[platform]}</div>`))}</td>
  <td>${employee.groups.join("、") || "（无）"}</td>
  <td>${employee.status === "active" ? [...actor.permissions].sort().join("、") || "（无）" : "（已停用，全部拒绝）"}</td>
  <td>${employee.status === "active" ? scopeText(scope) : ""}</td>
  <td><a href="/employees/${encodeURIComponent(employee.subjectId)}">编辑</a></td>
</tr>`;
})}
</tbody>
</table>`,
  );
}

export function employeeForm(
  viewer: Viewer,
  revision: number,
  policy: PolicyFile,
  employee: EmployeeSpec | null,
  errors: readonly string[] = [],
): SafeHtml {
  const isNew = employee === null;
  const current: EmployeeSpec = employee ?? { subjectId: "", name: "", status: "active", groups: [], accounts: {} };
  return layout(
    isNew ? "新增员工" : `编辑员工 ${current.subjectId}`,
    viewer,
    html`${errorList(errors)}
<form method="post" action="/employees/save">
  ${csrfField(viewer)}${baseField(revision)}
  <input type="hidden" name="mode" value="${isNew ? "new" : "edit"}">
  <div class="form-grid">
    <label for="subject_id">工号</label>
    ${
      isNew
        ? html`<input id="subject_id" name="subject_id" value="${current.subjectId}" maxlength="128" required>`
        : html`<span>${current.subjectId}<input type="hidden" name="subject_id" value="${current.subjectId}"></span>`
    }
    <label for="name">姓名</label>
    <input id="name" name="name" value="${current.name}" maxlength="128" required>
    <label for="status">状态</label>
    <select id="status" name="status">
      <option value="active"${current.status === "active" ? html` selected` : ""}>在职</option>
      <option value="disabled"${current.status === "disabled" ? html` selected` : ""}>停用</option>
    </select>
    ${
      isNew
        ? html`<label for="wecom">企业微信 userid</label>
    <input id="wecom" name="wecom" value="${current.accounts.wecom ?? ""}" maxlength="128">
    <label for="dingtalk">钉钉 userid</label>
    <input id="dingtalk" name="dingtalk" value="${current.accounts.dingtalk ?? ""}" maxlength="128">`
        : html`<span>平台账号</span>
    <div>${PLATFORMS.map((platform) => (current.accounts[platform] === undefined ? "" : html`<div>${platform}: ${current.accounts[platform]}</div>`))}
    <div class="muted">已有员工的平台账号不能在页面上修改（防止把别人的工号绑到自己的账号上冒充）。请在服务器上执行 pnpm console:account &lt;工号&gt; wecom &lt;userid&gt;。</div></div>`
    }
    <span>所属组</span>
    <div>${[...policy.groups.keys()].sort().map(
      (group) =>
        html`<label><input type="checkbox" name="groups" value="${group}"${current.groups.includes(group) ? html` checked` : ""}> ${group}</label><br>`,
    )}</div>
  </div>
  <div class="actions"><button type="submit">预览改动</button><a href="/employees">返回</a></div>
</form>`,
  );
}

// ---- 组与权限矩阵 ----

export function groupsPage(
  viewer: Viewer,
  revision: number,
  policy: PolicyFile,
  permissions: readonly string[],
  contracts: readonly CapabilityContract[],
): SafeHtml {
  const groups = [...policy.groups.keys()].sort();
  const warnings = new Map<string, GroupWarning[]>(
    groups.map((name) => [name, groupWarnings(policy.groups.get(name) ?? emptyGroup(), contracts)]),
  );
  const members = (name: string): number => policy.employees.filter((employee) => employee.groups.includes(name)).length;
  return layout(
    "组与权限",
    viewer,
    html`<p class="muted">策略版本 ${revision}。勾选后点"预览改动"，确认前不会生效。列是契约声明的权限点。</p>
<form method="post" action="/groups/matrix">
  ${csrfField(viewer)}${baseField(revision)}
  <table class="matrix">
    <thead><tr><th>组</th><th>人数</th>${permissions.map((permission) => html`<th>${permission}</th>`)}<th>数据范围</th><th></th></tr></thead>
    <tbody>
    ${groups.map((name, groupIndex) => {
      const group = policy.groups.get(name) ?? emptyGroup();
      const groupWarningsList = warnings.get(name) ?? [];
      return html`<tr>
      <td>${name}${group.description === "" ? "" : html`<div class="muted">${group.description}</div>`}</td>
      <td>${members(name)}</td>
      ${permissions.map(
        (permission, permissionIndex) =>
          html`<td><input type="checkbox" name="perm" value="${groupIndex}:${permissionIndex}"${group.permissions.includes(permission) ? html` checked` : ""} aria-label="${name} ${permission}"></td>`,
      )}
      <td class="${groupWarningsList.length > 0 ? "warn" : ""}">${scopeText(group.scope)}${groupWarningsList.map(
        (warning) => html`<div class="warn">⚠ ${warning.message}</div>`,
      )}</td>
      <td><a href="/groups/${encodeURIComponent(name)}">编辑</a></td>
    </tr>`;
    })}
    </tbody>
  </table>
  <div class="actions"><button type="submit">预览改动</button><a href="/groups/new">新建组</a></div>
</form>`,
  );
}

function emptyGroup(): PolicyGroupSpec {
  return { description: "", permissions: [], scope: {} };
}

export function groupForm(
  viewer: Viewer,
  revision: number,
  name: string | null,
  group: PolicyGroupSpec | null,
  dimensions: readonly string[],
  memberCount: number,
  errors: readonly string[] = [],
): SafeHtml {
  const isNew = name === null;
  const current = group ?? emptyGroup();
  const allDimensions = [...new Set([...dimensions, ...Object.keys(current.scope)])].sort();
  return layout(
    isNew ? "新建组" : `编辑组 ${name}`,
    viewer,
    html`${errorList(errors)}
<form method="post" action="/groups/save">
  ${csrfField(viewer)}${baseField(revision)}
  <input type="hidden" name="mode" value="${isNew ? "new" : "edit"}">
  <div class="form-grid">
    <label for="name">组名</label>
    ${
      isNew
        ? html`<input id="name" name="name" maxlength="128" required>`
        : html`<span>${name}<input type="hidden" name="name" value="${name}"></span>`
    }
    <label for="description">说明</label>
    <input id="description" name="description" value="${current.description}" maxlength="500">
    ${allDimensions.map(
      (dimension) => html`<label for="scope_${dimension}">数据范围 ${dimension}</label>
    <div><textarea id="scope_${dimension}" name="scope_${dimension}">${(current.scope[dimension] ?? []).join("\n")}</textarea>
    <div class="muted">每行一个值；* 表示不限。留空表示这个组不授予该维度。</div></div>`,
    )}
  </div>
  <p class="muted">权限点在"组与权限"矩阵里勾选。</p>
  <div class="actions"><button type="submit">预览改动</button><a href="/groups">返回</a></div>
</form>
${
  isNew
    ? ""
    : html`<form method="post" action="/groups/delete" class="actions">
  ${csrfField(viewer)}${baseField(revision)}
  <input type="hidden" name="name" value="${name}">
  <button type="submit">删除这个组（${memberCount} 名成员会失去它）</button>
</form>`
}`,
  );
}

// ---- 能力 ----

export function capabilitiesPage(
  viewer: Viewer,
  revision: number,
  contracts: readonly CapabilityContract[],
  disabled: ReadonlyMap<string, string>,
): SafeHtml {
  const canEdit = viewer.roles.includes("admin");
  return layout(
    "能力",
    viewer,
    html`<p class="muted">策略版本 ${revision}。Console 只能临时停用能力，不能让契约里未发布的能力变得可用；上线新能力要改契约、走评审和测试。</p>
<table>
<thead><tr><th>能力</th><th>版本</th><th>名称</th><th>风险</th><th>副作用</th><th>数据密级</th><th>权限点</th><th>数据维度</th><th>负责人</th><th>契约状态</th><th>Console</th>${canEdit ? html`<th>操作</th>` : ""}</tr></thead>
<tbody>
${contracts.map((contract) => {
  const reason = disabled.get(contract.capabilityId);
  const owner = contract.raw["owner"];
  const team = typeof owner === "object" && owner !== null ? (owner as Record<string, unknown>)["team"] : undefined;
  return html`<tr class="${reason === undefined && contract.status === "published" ? "" : "deny"}">
  <td>${contract.capabilityId}</td>
  <td>${contract.version}</td>
  <td>${contract.displayName}</td>
  <td>${contract.riskLevel}</td>
  <td>${contract.sideEffect}</td>
  <td>${contract.dataClassification}</td>
  <td>${[contract.platformPermission, ...contract.additionalGrants].join("、")}</td>
  <td>${contract.requiresDataScope ? contract.scopeDimensions.join("、") : contract.scopeEnforcedBy === "source_system" ? "由源系统决定" : "（不要求）"}</td>
  <td>${typeof team === "string" ? team : ""}</td>
  <td>${contract.status}</td>
  <td>${reason === undefined ? html`<span class="ok">启用</span>` : html`<span class="error">已停用：${reason}</span>`}</td>
  ${
    canEdit
      ? html`<td>${
          reason === undefined
            ? html`<form method="post" action="/capabilities/disable" class="inline">
      ${csrfField(viewer)}${baseField(revision)}
      <input type="hidden" name="capability" value="${contract.capabilityId}">
      <input name="reason" placeholder="停用原因（必填）" maxlength="200" required>
      <button type="submit">停用</button></form>`
            : html`<form method="post" action="/capabilities/enable" class="inline">
      ${csrfField(viewer)}${baseField(revision)}
      <input type="hidden" name="capability" value="${contract.capabilityId}">
      <button type="submit">恢复</button></form>`
        }</td>`
      : ""
  }
</tr>`;
})}
</tbody>
</table>`,
  );
}

// ---- 草稿：预览与确认 ----

export function draftPage(viewer: Viewer, draft: PolicyDraft, error: string | null = null): SafeHtml {
  return layout(
    `确认改动：${draft.title}`,
    viewer,
    html`${error === null ? "" : html`<p class="error">${error}</p>`}
<p>基于策略版本 ${draft.baseRevision}。确认后 Runtime 与机器人会在 10 秒内生效。</p>
<p><strong>影响 ${draft.diff.affectedSubjects.size} 名员工</strong>${
      draft.diff.affectedSubjects.size === 0
        ? ""
        : html`：${[...draft.diff.affectedSubjects].sort().slice(0, 50).join("、")}${draft.diff.affectedSubjects.size > 50 ? " 等" : ""}`
    }</p>
${
  draft.diff.changes.length === 0
    ? html`<p class="notice">没有任何改动。</p>`
    : html`<ol class="changes">${draft.diff.changes.map((change) => html`<li>${change}</li>`)}</ol>`
}
<div class="actions">
  ${
    draft.diff.changes.length === 0
      ? ""
      : html`<form method="post" action="/changes/${draft.id}/apply" class="inline">${csrfField(viewer)}<button type="submit">确认保存</button></form>`
  }
  <form method="post" action="/changes/${draft.id}/cancel" class="inline">${csrfField(viewer)}<button type="submit">放弃</button></form>
</div>`,
  );
}

// ---- 授权模拟 ----

export function simulatePage(
  viewer: Viewer,
  revision: number,
  policy: PolicyFile,
  contracts: readonly CapabilityContract[],
  input: { readonly subject: string; readonly capability: string; readonly params: string },
  result: SimulationResult | null,
  everyone: readonly { readonly subjectId: string; readonly name: string; readonly result: SimulationResult }[] | null,
  errors: readonly string[],
): SafeHtml {
  return layout(
    "授权模拟",
    viewer,
    html`<p class="muted">按当前已保存的策略（版本 ${revision}）判断，顺序与网关一致：能力可见 → 停用名单 → 权限与数据范围 → 入参。<strong>不调用旧系统，不返回业务数据。</strong></p>
<form method="get" action="/simulate" class="filters">
  <label>员工 <select name="subject"><option value="">（全部在职员工）</option>${policy.employees.map(
    (employee) =>
      html`<option value="${employee.subjectId}"${employee.subjectId === input.subject ? html` selected` : ""}>${employee.subjectId} ${employee.name}</option>`,
  )}</select></label>
  <label>能力 <select name="capability">${contracts.map(
    (contract) =>
      html`<option value="${contract.capabilityId}"${contract.capabilityId === input.capability ? html` selected` : ""}>${contract.capabilityId}</option>`,
  )}</select></label>
  <label>入参（JSON，可不填） <textarea name="params" maxlength="4096">${input.params}</textarea></label>
  <button type="submit">模拟</button>
</form>
${errorList(errors)}
${result === null ? "" : simulationResult(input.subject, result)}
${
  everyone === null
    ? ""
    : html`<table>
<thead><tr><th>员工</th><th>结论</th><th>原因码</th><th>说明</th><th>生效范围</th></tr></thead>
<tbody>${everyone.map(
        (row) => html`<tr class="${row.result.allowed ? "" : "deny"}">
  <td>${row.subjectId} ${row.name}</td>
  <td>${row.result.allowed ? "放行" : "拒绝"}</td>
  <td>${row.result.reasonCode}</td>
  <td>${row.result.reason}</td>
  <td>${row.result.allowed ? scopeText(row.result.scope) : ""}</td>
</tr>`,
      )}</tbody>
</table>`
}`,
  );
}

function simulationResult(subject: string, result: SimulationResult): SafeHtml {
  return html`<div class="${result.allowed ? "ok" : "error"}">
  <p><strong>${subject}：${result.allowed ? "放行" : "拒绝"}</strong>（原因码 ${result.reasonCode}，在"${stageLabel(result.stage)}"这一步）</p>
  <p>${result.reason}</p>
  ${result.allowed ? html`<p>生效的数据范围：${scopeText(result.scope)}</p>` : ""}
</div>
${result.notes.map((note) => html`<p class="muted">${note}</p>`)}`;
}

function stageLabel(stage: SimulationResult["stage"]): string {
  switch (stage) {
    case "discover":
      return "能力可见";
    case "guard":
      return "停用名单";
    case "policy":
      return "权限与数据范围";
    case "input":
      return "入参校验";
    default:
      return "全部通过";
  }
}

// ---- 版本与回滚 ----

export function historyPage(
  viewer: Viewer,
  revision: number,
  snapshots: readonly { readonly revision: number; readonly createdBy: string; readonly createdAt: Date }[],
): SafeHtml {
  return layout(
    "版本",
    viewer,
    html`<p class="muted">当前策略版本 ${revision}。每次保存都会留一份完整快照。回滚也是一次新的改动，同样要先预览再确认。</p>
<table>
<thead><tr><th>版本</th><th>时间（北京）</th><th>操作人</th><th></th></tr></thead>
<tbody>${snapshots.map(
      (snapshot) => html`<tr>
  <td>${snapshot.revision}${snapshot.revision === revision ? html` <span class="ok">（当前）</span>` : ""}</td>
  <td class="nowrap">${shanghaiDateTime(snapshot.createdAt)}</td>
  <td>${snapshot.createdBy}</td>
  <td>${
    snapshot.revision === revision
      ? ""
      : html`<form method="post" action="/history/rollback" class="inline">
    ${csrfField(viewer)}${baseField(revision)}
    <input type="hidden" name="revision" value="${snapshot.revision}">
    <button type="submit">预览回滚到此版本</button></form>`
  }</td>
</tr>`,
    )}</tbody>
</table>
${snapshots.length === 0 ? html`<p class="notice">还没有快照。用 pnpm console:import 做首次导入后才会有。</p>` : ""}`,
  );
}

// ---- Console 操作记录 ----

export function adminEventsPage(viewer: Viewer, events: readonly AdminEventRow[], action: string): SafeHtml {
  return layout(
    "操作记录",
    viewer,
    html`<form method="get" action="/admin-events" class="filters">
  <label>操作类型 <input name="action" value="${action}" maxlength="64" placeholder="例如 policy.employee_update"></label>
  <button type="submit">筛选</button>
  <a href="/admin-events">清空</a>
</form>
<p class="muted">最近 ${events.length} 条（最多 200 条）。只能追加，不能修改或删除。</p>
<table>
<thead><tr><th>时间（北京）</th><th>操作人</th><th>操作</th><th>对象</th><th>详情</th></tr></thead>
<tbody>${events.map(
      (event) => html`<tr>
  <td class="nowrap">${shanghaiDateTime(event.occurredAt)}</td>
  <td>${event.adminSubjectId}</td>
  <td>${event.action}</td>
  <td>${event.target ?? ""}</td>
  <td>${detailView(event.detail)}</td>
</tr>`,
    )}</tbody>
</table>`,
  );
}

function detailView(detail: Readonly<Record<string, unknown>>): HtmlValue {
  const changes = detail["changes"];
  const rest = Object.fromEntries(Object.entries(detail).filter(([key]) => key !== "changes"));
  return html`${Object.keys(rest).length === 0 ? "" : html`<div class="muted">${JSON.stringify(rest)}</div>`}${
    Array.isArray(changes)
      ? html`<ul class="changes">${changes.map((change: unknown) => html`<li>${typeof change === "string" ? change : JSON.stringify(change)}</li>`)}</ul>`
      : ""
  }`;
}
