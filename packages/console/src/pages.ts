/**
 * Console 页面（服务端渲染）。只用 {@link html} 拼，插值一律转义。
 *
 * 不写内联脚本、不写内联样式：CSP 是 `default-src 'self'`，样式来自 /static/console.css。
 */
import type { AuditFilter } from "./filter.ts";
import { AUDIT_DECISIONS, AUDIT_RESULTS, encodeCursor, filterToParams, shanghaiDateTime } from "./filter.ts";
import type { HtmlValue, SafeHtml } from "./html.ts";
import { html } from "./html.ts";
import type { AuditPage, AuditRow, ConsoleRole } from "./store.ts";

export interface Viewer {
  readonly subjectId: string;
  readonly roles: readonly ConsoleRole[];
  readonly csrfToken: string | null;
  /** 页面顶部的提示（例如策略使用方的状态）。 */
  readonly banner?: SafeHtml;
}

/** 只显示当前角色能用的入口。服务端每个请求另外校验角色，导航只是方便。 */
function navFor(viewer: Viewer): SafeHtml {
  const has = (role: ConsoleRole): boolean => viewer.roles.includes(role);
  const links: [string, string, boolean][] = [
    ["/audit", "审计", has("auditor")],
    ["/employees", "员工", has("admin")],
    ["/groups", "组与权限", has("admin")],
    ["/capabilities", "能力", has("admin") || has("auditor")],
    ["/simulate", "授权模拟", has("admin")],
    ["/history", "版本", has("admin")],
    ["/admin-events", "操作记录", has("auditor")],
  ];
  return html`<nav>${links.filter(([, , visible]) => visible).map(([href, label]) => html`<a href="${href}">${label}</a> `)}</nav>`;
}

export function layout(title: string, viewer: Viewer | null, body: HtmlValue): SafeHtml {
  return html`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${title} · Portico Console</title>
<link rel="stylesheet" href="/static/console.css">
</head>
<body>
<header class="top">
  <span class="brand">Portico Console</span>
  ${
    viewer === null
      ? ""
      : html`${navFor(viewer)}
  <span class="who">${viewer.subjectId}（${viewer.roles.join("、")}）</span>
  ${
    viewer.csrfToken === null
      ? ""
      : html`<form method="post" action="/logout" class="inline">
    <input type="hidden" name="csrf" value="${viewer.csrfToken}">
    <button type="submit">退出</button>
  </form>`
  }`
  }
</header>
<main>
${viewer?.banner ?? ""}
<h1>${title}</h1>
${body}
</main>
</body>
</html>
`;
}

export function messagePage(title: string, message: string, viewer: Viewer | null = null): SafeHtml {
  return layout(title, viewer, html`<p class="notice">${message}</p>`);
}

export function loginPage(token: string | null, error: string | null): SafeHtml {
  if (token === null) {
    return layout(
      "登录",
      null,
      html`${error === null ? "" : html`<p class="error">${error}</p>`}
<p>Console 现阶段用一次性登录链接登录。请在服务器上运行：</p>
<pre>pnpm console:login-link &lt;工号&gt;</pre>
<p>链接 5 分钟内有效，只能使用一次。</p>`,
    );
  }
  // 不在 GET 上直接兑换：IM 的链接预览、安全网关的 URL 扫描会先 GET 一次，
  // 那样一次性令牌会在员工点开之前就被用掉。
  return layout(
    "确认登录",
    null,
    html`<form method="post" action="/login">
  <input type="hidden" name="token" value="${token}">
  <p>点击下面的按钮登录 Portico Console。</p>
  <button type="submit">登录</button>
</form>`,
  );
}

function decisionLabel(decision: string): string {
  return decision === "allow" ? "放行" : decision === "deny" ? "拒绝" : decision;
}

function resultLabel(result: string): string {
  switch (result) {
    case "pending":
      return "进行中";
    case "succeeded":
      return "成功";
    case "failed":
      return "失败";
    case "rejected":
      return "被拒";
    default:
      return result;
  }
}

function auditRow(row: AuditRow): SafeHtml {
  const trace = `/audit/trace/${encodeURIComponent(row.traceId)}`;
  return html`<tr class="${row.decision === "deny" ? "deny" : ""}">
  <td class="nowrap">${shanghaiDateTime(row.occurredAt)}</td>
  <td>${row.actorId}</td>
  <td>${row.capabilityId}${row.capabilityVersion === null ? "" : html`<span class="muted">@${row.capabilityVersion}</span>`}</td>
  <td>${row.phase === "attempt" ? "尝试" : "结果"}</td>
  <td>${decisionLabel(row.decision)}</td>
  <td>${resultLabel(row.resultStatus)}</td>
  <td>${row.reasonCode ?? ""}${row.reasonDetail === null ? "" : html`<div class="muted">${row.reasonDetail}</div>`}</td>
  <td class="num">${row.latencyMs}</td>
  <td><a href="${trace}">${row.traceId}</a></td>
  <td class="nowrap">${row.retentionUntil === null ? "按组织策略" : shanghaiDateTime(row.retentionUntil)}</td>
</tr>`;
}

function select(name: string, current: string | undefined, options: readonly (readonly [string, string])[]): SafeHtml {
  return html`<select name="${name}">
  <option value="">全部</option>
  ${options.map(
    ([value, label]) => html`<option value="${value}"${value === current ? html` selected` : ""}>${label}</option>`,
  )}
</select>`;
}

function auditTable(rows: readonly AuditRow[]): SafeHtml {
  if (rows.length === 0) {
    return html`<p class="notice">没有符合条件的记录。</p>`;
  }
  return html`<table>
<thead><tr>
  <th>时间（北京）</th><th>员工</th><th>能力</th><th>阶段</th><th>决定</th><th>结果</th>
  <th>原因</th><th>耗时 ms</th><th>trace</th><th>保留至</th>
</tr></thead>
<tbody>
${rows.map(auditRow)}
</tbody>
</table>`;
}

export function auditPage(
  viewer: Viewer,
  filter: AuditFilter,
  page: AuditPage | null,
  errors: readonly string[],
): SafeHtml {
  const params = filterToParams(filter);
  const exportHref = `/audit/export.csv${params.size > 0 ? `?${params.toString()}` : ""}`;
  let nextHref: string | null = null;
  const next = page === null ? null : page.next;
  if (next !== null) {
    const nextParams = filterToParams(filter);
    nextParams.set("after", encodeCursor(next));
    nextHref = `/audit?${nextParams.toString()}`;
  }

  return layout(
    "审计",
    viewer,
    html`<form method="get" action="/audit" class="filters">
  <label>开始日期 <input type="date" name="from" value="${filter.from ?? ""}"></label>
  <label>结束日期 <input type="date" name="to" value="${filter.to ?? ""}"></label>
  <label>员工 <input name="actor" value="${filter.actor ?? ""}" maxlength="128"></label>
  <label>能力 <input name="capability" value="${filter.capability ?? ""}" maxlength="128"></label>
  <label>决定 ${select("decision", filter.decision, AUDIT_DECISIONS.map((value) => [value, decisionLabel(value)] as const))}</label>
  <label>结果 ${select("result", filter.result, AUDIT_RESULTS.map((value) => [value, resultLabel(value)] as const))}</label>
  <label>原因码 <input name="reason" value="${filter.reasonCode ?? ""}" maxlength="64"></label>
  <label>trace <input name="trace" value="${filter.trace ?? ""}" maxlength="128"></label>
  <button type="submit">查询</button>
  <a href="/audit">清空</a>
</form>
${errors.length > 0 ? html`<ul class="error">${errors.map((error) => html`<li>${error}</li>`)}</ul>` : ""}
${page === null ? "" : auditTable(page.rows)}
<p class="pager">
  ${nextHref === null ? "" : html`<a href="${nextHref}">下一页 →</a>`}
  ${page === null ? "" : html`<a href="${exportHref}">导出 CSV（最多 10000 行）</a>`}
</p>
<p class="muted">每次调用通常有两条记录：先记"尝试"，再记"结果"。点 trace 可以看到同一次调用的全部记录。时间按北京时间显示，日期筛选也按北京时间。Console 只显示调用记录，不显示业务数据。</p>`,
  );
}

export function tracePage(viewer: Viewer, traceId: string, rows: readonly AuditRow[]): SafeHtml {
  return layout(
    `trace ${traceId}`,
    viewer,
    html`<p><a href="/audit?${filterToParams({ trace: traceId }).toString()}">← 按这个 trace 筛选</a></p>
${auditTable(rows)}`,
  );
}
