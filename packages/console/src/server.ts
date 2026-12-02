/**
 * Console 的 HTTP 服务（设计 §4 / §7）。
 *
 * 路由（C1）：
 *   GET  /                    → 跳到 /audit
 *   GET  /login[?token=…]     登录说明，或"确认登录"按钮（不在 GET 上兑换令牌）
 *   POST /login               兑换一次性令牌，建会话
 *   POST /logout              需要 CSRF 令牌
 *   GET  /audit               审计列表（auditor）
 *   GET  /audit/trace/:id     同一次调用的全部记录（auditor）
 *   GET  /audit/export.csv    导出（auditor），导出动作本身记 Console 操作审计
 *   GET  /static/console.css
 *   GET  /healthz
 *
 * 每个请求：校验 Host；所有响应带安全头；POST 校验 Origin；角色每次都从库里重新读
 * （撤销角色立即生效）。
 */
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { CapabilityRegistry } from "@portico/runtime";

import { createAdminRoutes } from "./admin.ts";
import { CSV_BOM, csvRow } from "./csv.ts";
import { parseAuditQuery, shanghaiDateTime } from "./filter.ts";
import type { SafeHtml } from "./html.ts";
import { auditPage, loginPage, messagePage, tracePage } from "./pages.ts";
import type { Viewer } from "./pages.ts";
import { AUDIT_EXPORT_MAX_ROWS, AUDIT_PAGE_SIZE } from "./store.ts";
import type { ConsoleRole, ConsoleStore, Session } from "./store.ts";
import { hashToken, hashesEqual, isWellFormedToken } from "./tokens.ts";

export const SESSION_COOKIE = "__Host-portico_console";
/**
 * CSRF 令牌的原文放在第二个 cookie 里（同样 HttpOnly、SameSite=Strict），页面渲染时由服务端
 * 读出来填进表单。库里只存它的哈希，提交时比对哈希——跨站页面既读不到这个 cookie，
 * 也读不到页面内容，拿不到令牌原文。
 */
export const CSRF_COOKIE = "__Host-portico_console_csrf";
/** 表单上限：权限矩阵的勾选框多，给到 64KB。 */
export const MAX_FORM_BYTES = 64 * 1024;

const STATIC_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "static");
const CSS = readFileSync(join(STATIC_DIR, "console.css"), "utf8");

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
};

export interface ConsoleServerOptions {
  readonly store: ConsoleStore;
  /** 浏览器访问的地址，例如 http://localhost:8200。用于校验 Host 与 Origin。 */
  readonly publicUrl: string;
  readonly now?: () => Date;
  readonly log?: (line: string) => void;
  /** 每个 IP 每分钟最多几次登录尝试。 */
  readonly loginAttemptsPerMinute?: number;
  /**
   * 能力目录（C3 的能力页、权限矩阵、授权模拟用）。缺省时只提供 C1 的审计页面。
   */
  readonly registry?: CapabilityRegistry;
}

class FormTooLarge extends Error {}

function readForm(request: IncomingMessage): Promise<URLSearchParams> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_FORM_BYTES) {
        chunks.push(chunk);
      }
    });
    request.on("end", () => {
      if (size > MAX_FORM_BYTES) {
        reject(new FormTooLarge());
        return;
      }
      resolve(new URLSearchParams(Buffer.concat(chunks).toString("utf8")));
    });
    request.on("error", reject);
  });
}

function parseCookies(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  for (const part of (header ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index <= 0) {
      continue;
    }
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    // 同名 cookie 出现多次时只认第一个之外全部作废：直接判为无效，避免注入的同名 cookie 混淆
    if (cookies.has(name)) {
      cookies.set(name, "");
      continue;
    }
    cookies.set(name, value);
  }
  return cookies;
}

function cookie(name: string, value: string, maxAgeSeconds: number): string {
  return `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${String(maxAgeSeconds)}`;
}

/** 按 IP 的固定窗口限速。只是挡暴力尝试，不追求精确。 */
class RateLimiter {
  readonly #limit: number;
  readonly #windows = new Map<string, { start: number; count: number }>();

  constructor(limit: number) {
    this.#limit = limit;
  }

  allow(key: string, nowMs: number): boolean {
    const window = this.#windows.get(key);
    if (window === undefined || nowMs - window.start >= 60_000) {
      if (this.#windows.size > 10_000) {
        this.#windows.clear();
      }
      this.#windows.set(key, { start: nowMs, count: 1 });
      return true;
    }
    window.count += 1;
    return window.count <= this.#limit;
  }
}

interface Authenticated {
  readonly sessionId: string;
  readonly session: Session;
  readonly roles: readonly ConsoleRole[];
}

export function createConsoleServer(options: ConsoleServerOptions): Server {
  const store = options.store;
  const now = options.now ?? ((): Date => new Date());
  const log = options.log ?? ((): void => undefined);
  const publicUrl = new URL(options.publicUrl);
  const expectedOrigin = publicUrl.origin;
  const expectedHost = publicUrl.host;
  const limiter = new RateLimiter(options.loginAttemptsPerMinute ?? 10);

  const emit = (event: Record<string, unknown>): void => {
    try {
      log(JSON.stringify(event));
    } catch {
      // 日志不能拖垮服务
    }
  };

  const withCsrf = (request: IncomingMessage, viewer: Viewer, session: Session): Viewer => {
    const value = parseCookies(request.headers.cookie).get(CSRF_COOKIE) ?? "";
    return isWellFormedToken(value) && hashesEqual(hashToken(value), session.csrfTokenHash)
      ? { ...viewer, csrfToken: value }
      : viewer;
  };

  const send = (
    response: ServerResponse,
    status: number,
    body: string,
    contentType: string,
    extra: Record<string, string | string[]> = {},
  ): void => {
    response.writeHead(status, { ...SECURITY_HEADERS, "content-type": contentType, ...extra });
    response.end(body);
  };

  const page = (
    response: ServerResponse,
    status: number,
    content: SafeHtml,
    extra: Record<string, string | string[]> = {},
  ): void => {
    send(response, status, content.toString(), "text/html; charset=utf-8", extra);
  };

  const redirect = (response: ServerResponse, location: string, extra: Record<string, string | string[]> = {}): void => {
    send(response, 303, "", "text/plain; charset=utf-8", { location, ...extra });
  };

  const currentSession = async (
    request: IncomingMessage,
  ): Promise<{ sessionId: string; session: Session } | null> => {
    const sessionId = parseCookies(request.headers.cookie).get(SESSION_COOKIE) ?? "";
    if (!isWellFormedToken(sessionId)) {
      return null;
    }
    const session = await store.getSession(sessionId, now());
    return session === null ? null : { sessionId, session };
  };

  const authenticate = async (request: IncomingMessage): Promise<Authenticated | null> => {
    const current = await currentSession(request);
    if (current === null) {
      return null;
    }
    const { sessionId, session } = current;
    // 角色每次都重新读：撤销立即生效
    const roles = await store.rolesOf(session.orgId, session.subjectId);
    if (roles.length === 0) {
      return null;
    }
    return { sessionId, session, roles };
  };

  /** 需要其中任一角色。未登录跳登录页；已登录但没有角色给 403。 */
  const requireAnyRole = async (
    request: IncomingMessage,
    response: ServerResponse,
    roles: readonly ConsoleRole[],
  ): Promise<{ auth: Authenticated; viewer: Viewer } | null> => {
    const auth = await authenticate(request);
    if (auth === null) {
      redirect(response, "/login");
      return null;
    }
    const viewer = withCsrf(request, { subjectId: auth.session.subjectId, roles: auth.roles, csrfToken: null }, auth.session);
    if (!roles.some((role) => auth.roles.includes(role))) {
      emit({ event: "console.forbidden", role: roles.join("|") });
      page(response, 403, messagePage("没有权限", `这个页面需要 ${roles.join(" 或 ")} 角色。`, viewer));
      return null;
    }
    return { auth, viewer };
  };

  const requireRole = (
    request: IncomingMessage,
    response: ServerResponse,
    role: ConsoleRole,
  ): Promise<{ auth: Authenticated; viewer: Viewer } | null> => requireAnyRole(request, response, [role]);

  /** 读表单并校验会话绑定的 CSRF 令牌。失败时写好 403 并返回 null。 */
  const readCheckedForm = async (
    request: IncomingMessage,
    response: ServerResponse,
    auth: Authenticated,
  ): Promise<URLSearchParams | null> => {
    const form = await readForm(request);
    const csrf = form.getAll("csrf");
    const presented = csrf.length === 1 ? (csrf[0] ?? "") : "";
    if (!isWellFormedToken(presented) || !hashesEqual(hashToken(presented), auth.session.csrfTokenHash)) {
      emit({ event: "console.csrf_rejected" });
      page(response, 403, messagePage("请求被拒绝", "会话已失效或请求来源不可信，请刷新页面后重试。"));
      return null;
    }
    return form;
  };

  const admin =
    options.registry === undefined
      ? null
      : createAdminRoutes({
          store,
          registry: options.registry,
          helpers: {
            requireAnyRole,
            readCheckedForm,
            page,
            redirect,
            now,
          },
        });

  const originAllowed = (request: IncomingMessage): boolean => {
    const origin = request.headers.origin;
    // 现代浏览器的表单 POST 都会带 Origin；不带的只可能是非浏览器客户端，照样要求 CSRF 令牌
    return origin === undefined || origin === expectedOrigin;
  };

  const handleLoginPost = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const ip = request.socket.remoteAddress ?? "unknown";
    if (!limiter.allow(ip, now().getTime())) {
      emit({ event: "console.login_rate_limited" });
      page(response, 429, loginPage(null, "尝试次数过多，请一分钟后再试。"));
      return;
    }
    const form = await readForm(request);
    const tokens = form.getAll("token");
    const token = tokens.length === 1 ? (tokens[0] ?? "") : "";
    const identity = isWellFormedToken(token) ? await store.redeemLoginToken(token, now()) : null;
    if (identity === null) {
      emit({ event: "console.login_failed" });
      page(response, 401, loginPage(null, "登录链接无效、已过期或已使用。请重新生成。"));
      return;
    }
    const roles = await store.rolesOf(identity.orgId, identity.subjectId);
    if (roles.length === 0) {
      emit({ event: "console.login_no_role" });
      page(response, 403, messagePage("没有权限", "你没有任何 Console 角色。"));
      return;
    }
    const created = await store.createSession(identity.orgId, identity.subjectId, now());
    await store.recordAdminEvent(
      { orgId: identity.orgId, adminSubjectId: identity.subjectId, action: "console.login", detail: { method: "login_link" } },
      now(),
    );
    emit({ event: "console.login" });
    const maxAge = Math.floor((created.expiresAt.getTime() - now().getTime()) / 1000);
    // 跳到 /，由 / 按角色分流：只有 admin 的人不该先看到一个 403（第 10 轮复核 R10-13）
    redirect(response, "/", {
      "set-cookie": [cookie(SESSION_COOKIE, created.sessionId, maxAge), cookie(CSRF_COOKIE, created.csrfToken, maxAge)],
    });
  };

  const handleLogout = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    // 退出不要求角色：角色被撤销的人也要能退出
    const auth = await currentSession(request);
    const form = await readForm(request);
    const csrf = form.getAll("csrf");
    const presented = csrf.length === 1 ? (csrf[0] ?? "") : "";
    if (
      auth === null ||
      !isWellFormedToken(presented) ||
      !hashesEqual(hashToken(presented), auth.session.csrfTokenHash)
    ) {
      emit({ event: "console.csrf_rejected" });
      page(response, 403, messagePage("请求被拒绝", "会话已失效或请求来源不可信，请重新登录。"));
      return;
    }
    await store.deleteSession(auth.sessionId);
    await store.recordAdminEvent(
      { orgId: auth.session.orgId, adminSubjectId: auth.session.subjectId, action: "console.logout" },
      now(),
    );
    redirect(response, "/login", { "set-cookie": [cookie(SESSION_COOKIE, "", 0), cookie(CSRF_COOKIE, "", 0)] });
  };

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    // DNS 重绑定防护：Host 必须是配置的对外地址
    if (request.headers.host !== expectedHost) {
      send(response, 421, "misdirected request", "text/plain; charset=utf-8");
      return;
    }
    let url: URL;
    try {
      url = new URL(request.url ?? "/", expectedOrigin);
    } catch {
      send(response, 400, "bad request", "text/plain; charset=utf-8");
      return;
    }
    const method = request.method ?? "GET";
    const path = url.pathname;

    if (method === "POST" && !originAllowed(request)) {
      emit({ event: "console.origin_rejected" });
      page(response, 403, messagePage("请求被拒绝", "请求来源不可信。"));
      return;
    }

    if (method === "GET" && path === "/healthz") {
      send(response, 200, "ok", "text/plain; charset=utf-8");
      return;
    }
    if (method === "GET" && path === "/static/console.css") {
      send(response, 200, CSS, "text/css; charset=utf-8", { "cache-control": "public, max-age=300" });
      return;
    }
    if (method === "GET" && path === "/") {
      const auth = await authenticate(request);
      if (auth === null) {
        redirect(response, "/login");
        return;
      }
      if (auth.roles.includes("auditor")) {
        redirect(response, "/audit");
      } else if (auth.roles.includes("admin")) {
        redirect(response, "/employees");
      } else {
        const viewer = withCsrf(request, { subjectId: auth.session.subjectId, roles: auth.roles, csrfToken: null }, auth.session);
        page(response, 200, messagePage("没有可用页面", "operator 角色的待核对页面还没有提供，请在服务器上用 pnpm db:uncertain 处理。", viewer));
      }
      return;
    }
    if (path === "/login") {
      if (method === "GET") {
        const tokens = url.searchParams.getAll("token");
        const candidate = tokens.length === 1 ? (tokens[0] ?? "") : "";
        const token = isWellFormedToken(candidate) ? candidate : null;
        page(response, 200, loginPage(token, tokens.length > 0 && token === null ? "登录链接格式不对。" : null));
        return;
      }
      if (method === "POST") {
        await handleLoginPost(request, response);
        return;
      }
    }
    if (path === "/logout" && method === "POST") {
      await handleLogout(request, response);
      return;
    }

    if (method === "GET" && path === "/audit") {
      const allowed = await requireRole(request, response, "auditor");
      if (allowed === null) {
        return;
      }
      const viewer = allowed.viewer;
      const parsed = parseAuditQuery(url.searchParams);
      if (!parsed.ok) {
        page(response, 400, auditPage(viewer, parsed.filter, null, parsed.errors));
        return;
      }
      const result = await store.queryAudit(allowed.auth.session.orgId, parsed.filter, parsed.cursor, AUDIT_PAGE_SIZE);
      page(response, 200, auditPage(viewer, parsed.filter, result, []));
      return;
    }

    if (method === "GET" && path.startsWith("/audit/trace/")) {
      const allowed = await requireRole(request, response, "auditor");
      if (allowed === null) {
        return;
      }
      const viewer = allowed.viewer;
      let traceId: string;
      try {
        traceId = decodeURIComponent(path.slice("/audit/trace/".length));
      } catch {
        traceId = "";
      }
      if (!/^[A-Za-z0-9._:-]{1,128}$/.test(traceId)) {
        page(response, 400, messagePage("参数错误", "trace_id 格式不对。", viewer));
        return;
      }
      const rows = await store.traceEvents(allowed.auth.session.orgId, traceId);
      page(response, 200, tracePage(viewer, traceId, rows));
      return;
    }

    if (method === "GET" && path === "/audit/export.csv") {
      const allowed = await requireRole(request, response, "auditor");
      if (allowed === null) {
        return;
      }
      const parsed = parseAuditQuery(url.searchParams);
      if (!parsed.ok) {
        send(response, 400, parsed.errors.join("\n"), "text/plain; charset=utf-8");
        return;
      }
      const result = await store.queryAudit(allowed.auth.session.orgId, parsed.filter, null, AUDIT_EXPORT_MAX_ROWS);
      let body =
        CSV_BOM +
        csvRow([
          "时间（北京）",
          "员工",
          "能力",
          "能力版本",
          "操作",
          "阶段",
          "决定",
          "结果",
          "原因码",
          "原因说明",
          "资源",
          "trace",
          "耗时ms",
          "保留至",
          "事件ID",
        ]);
      for (const row of result.rows) {
        body += csvRow([
          shanghaiDateTime(row.occurredAt),
          row.actorId,
          row.capabilityId,
          row.capabilityVersion,
          row.operation,
          row.phase,
          row.decision,
          row.resultStatus,
          row.reasonCode,
          row.reasonDetail,
          row.resourceId,
          row.traceId,
          row.latencyMs,
          row.retentionUntil === null ? null : shanghaiDateTime(row.retentionUntil),
          row.eventId,
        ]);
      }
      await store.recordAdminEvent(
        {
          orgId: allowed.auth.session.orgId,
          adminSubjectId: allowed.auth.session.subjectId,
          action: "audit.export",
          detail: { filter: parsed.filter, rows: result.rows.length, truncated: result.next !== null },
        },
        now(),
      );
      emit({ event: "console.audit_export", rows: result.rows.length });
      send(response, 200, body, "text/csv; charset=utf-8", {
        "content-disposition": `attachment; filename="portico-audit-${shanghaiDateTime(now()).slice(0, 10)}.csv"`,
      });
      return;
    }

    if (admin !== null && (await admin.handle(request, response, url))) {
      return;
    }

    send(response, method === "GET" || method === "POST" ? 404 : 405, "not found", "text/plain; charset=utf-8");
  };

  const server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      if (error instanceof FormTooLarge) {
        if (!response.headersSent) {
          send(response, 413, "payload too large", "text/plain; charset=utf-8");
        }
        return;
      }
      emit({ event: "console.error", error: error instanceof Error ? error.name : "unknown" });
      if (!response.headersSent) {
        send(response, 500, "internal error", "text/plain; charset=utf-8");
      }
    });
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  return server;
}
