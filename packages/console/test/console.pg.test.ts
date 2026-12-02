/**
 * Console 与真实 Postgres（临时 schema）：存储层 + HTTP 端到端。
 *
 * 连接串来自 `PORTICO_TEST_DATABASE_URL`；与 store-postgres 的测试同一套跳过规则：
 * 没设置时跳过，但 `PORTICO_REQUIRE_DB_TESTS=1` 时判失败。
 */
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import type { Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { StorePool, insertAuditRow, migrate } from "@portico/store-postgres";

import {
  AUDIT_PAGE_SIZE,
  CSRF_COOKIE,
  ConsoleStore,
  SESSION_COOKIE,
  SESSION_IDLE_MS,
  createConsoleServer,
  hashToken,
} from "../src/index.ts";

const DSN = process.env["PORTICO_TEST_DATABASE_URL"] ?? "";
const REQUIRE = process.env["PORTICO_REQUIRE_DB_TESTS"] === "1";
const ENABLED = DSN !== "";

if (!ENABLED && REQUIRE) {
  throw new Error("PORTICO_REQUIRE_DB_TESTS=1 但 PORTICO_TEST_DATABASE_URL 未设置：Postgres 测试必须真的运行");
}

const SCHEMA = `portico_test_console_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
const ORG = "org-demo";
const OTHER_ORG = "org-other";
const T0 = new Date("2026-12-02T00:30:00Z");

let pool: StorePool | undefined;
let store: ConsoleStore;
let server: Server | undefined;
let base = "";
let host = "";
const clock = { now: T0 };
let tick = 0;
const logs: string[] = [];

const maybeDescribe = ENABLED ? describe : describe.skip;

function activePool(): StorePool {
  if (pool === undefined) {
    throw new Error("连接池未初始化");
  }
  return pool;
}

async function seedAudit(count: number, overrides: Partial<Parameters<typeof insertAuditRow>[1]> = {}): Promise<void> {
  // 并行写入：测试库在远端时逐条串行写 100 多行会超过默认 5 秒。
  // 每行的 occurredAt 都是显式给的，写入顺序不影响结果。
  const rows = Array.from({ length: count }, (_unused, index) => index);
  await Promise.all(rows.map(async (index) => {
    await insertAuditRow(activePool(), {
      orgId: ORG,
      actorId: "U-1001",
      capabilityId: "erp.order.search",
      capabilityVersion: "1.2.0",
      operation: "invoke",
      phase: "outcome",
      decision: "allow",
      reasonCode: "OK",
      traceId: `trc_seed_${String(index)}`,
      resultStatus: "succeeded",
      latencyMs: index,
      // 同一毫秒内多条，验证游标不会丢行或重复
      occurredAt: new Date(T0.getTime() - Math.floor(index / 3)),
      ...overrides,
    });
  }));
}

interface Response2 {
  readonly status: number;
  readonly text: string;
  readonly headers: Headers;
  readonly cookies: string[];
}

interface RequestOptions {
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
  readonly cookie?: string;
}

/** 用 node:http 发请求：fetch 不允许自定义 Host / Origin 这类头。 */
function request(path: string, options: RequestOptions = {}): Promise<Response2> {
  const headers: Record<string, string> = { host, ...options.headers };
  if (options.cookie !== undefined) {
    headers["cookie"] = options.cookie;
  }
  const body = options.body ?? "";
  if (body !== "") {
    headers["content-length"] = String(Buffer.byteLength(body));
  }
  return new Promise((resolve, reject) => {
    const req = httpRequest(`${base}${path}`, { method: options.method ?? "GET", headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const result = new Headers();
        for (const [name, value] of Object.entries(res.headers)) {
          if (typeof value === "string") {
            result.set(name, value);
          }
        }
        resolve({
          status: res.statusCode ?? 0,
          text: Buffer.concat(chunks).toString("utf8"),
          headers: result,
          cookies: res.headers["set-cookie"] ?? [],
        });
      });
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(body);
  });
}

function form(fields: Record<string, string>, origin = `http://${host}`): RequestOptions {
  return {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", origin },
    body: new URLSearchParams(fields).toString(),
  };
}

async function freePort(): Promise<number> {
  const probe = createNetServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => {
    probe.close(() => {
      resolve();
    });
  });
  return port;
}

/** 授予角色、生成登录链接、POST 登录，返回 cookie 头与 CSRF 原文。 */
async function login(subjectId: string, roles: readonly ("admin" | "auditor" | "operator")[]): Promise<{ cookie: string; csrf: string }> {
  for (const role of roles) {
    await store.grantRole(ORG, subjectId, role, "cli", clock.now);
  }
  const token = await store.createLoginToken(ORG, subjectId, "cli", clock.now);
  const response = await request("/login", form({ token }));
  expect(response.status).toBe(303);
  const pairs = response.cookies.map((line) => line.split(";")[0] ?? "");
  const csrf = pairs.find((pair) => pair.startsWith(`${CSRF_COOKIE}=`))?.slice(CSRF_COOKIE.length + 1) ?? "";
  return { cookie: pairs.join("; "), csrf };
}

maybeDescribe("Console（临时 schema）", () => {
  beforeAll(async () => {
    pool = new StorePool({ connectionString: DSN, schema: SCHEMA, max: 4 });
    await pool.withClient(async (client) => {
      await client.query(`CREATE SCHEMA IF NOT EXISTS ${SCHEMA}`);
      await migrate(client, { schema: SCHEMA });
    });
    store = new ConsoleStore(pool);
    const port = await freePort();
    server = createConsoleServer({
      store,
      publicUrl: `http://localhost:${String(port)}`,
      now: () => clock.now,
      log: (line) => logs.push(line),
    });
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${String(port)}`;
    host = `localhost:${String(port)}`;
  });

  afterAll(async () => {
    if (server !== undefined) {
      await new Promise<void>((resolve) => {
        server?.close(() => {
          resolve();
        });
      });
    }
    if (pool !== undefined) {
      await pool.withClient(async (client) => {
        await client.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
      });
      await pool.close();
    }
  });

  beforeEach(async () => {
    // 每个用例往后推 2 分钟：登录限速按分钟计，用例之间互不影响
    tick += 1;
    clock.now = new Date(T0.getTime() + tick * 120_000);
    logs.length = 0;
    await activePool().query("TRUNCATE audit_events, console_roles, console_login_tokens, console_sessions");
  });

  describe("迁移 0005", () => {
    it("admin_events 不能改也不能删", async () => {
      await store.recordAdminEvent({ orgId: ORG, adminSubjectId: "cli", action: "test.event" }, clock.now);
      await expect(activePool().query("UPDATE admin_events SET target = 'x'")).rejects.toThrow(/只能追加/);
      await expect(activePool().query("DELETE FROM admin_events")).rejects.toThrow(/只能追加/);
    });

    it("action 格式受约束", async () => {
      await expect(
        store.recordAdminEvent({ orgId: ORG, adminSubjectId: "cli", action: "Bad Action" }, clock.now),
      ).rejects.toThrow();
    });
  });

  describe("一次性登录令牌", () => {
    it("只能用一次；过期不能用；库里只有哈希", async () => {
      await store.grantRole(ORG, "U-9", "auditor", "cli", clock.now);
      const token = await store.createLoginToken(ORG, "U-9", "cli", clock.now);
      const stored = await activePool().query<{ token_hash: string }>("SELECT token_hash FROM console_login_tokens");
      expect(stored.rows.map((row) => row.token_hash)).toEqual([hashToken(token)]);

      expect(await store.redeemLoginToken(token, clock.now)).toEqual({ orgId: ORG, subjectId: "U-9" });
      expect(await store.redeemLoginToken(token, clock.now)).toBeNull();

      const late = await store.createLoginToken(ORG, "U-9", "cli", clock.now);
      expect(await store.redeemLoginToken(late, new Date(clock.now.getTime() + 5 * 60_000))).toBeNull();
    });

    it("并发兑换同一个令牌：只有一个成功", async () => {
      const token = await store.createLoginToken(ORG, "U-9", "cli", clock.now);
      const results = await Promise.all(Array.from({ length: 5 }, () => store.redeemLoginToken(token, clock.now)));
      expect(results.filter((result) => result !== null)).toHaveLength(1);
    });
  });

  describe("登录与会话", () => {
    it("GET 登录链接不兑换令牌（防链接预览），POST 才兑换", async () => {
      await store.grantRole(ORG, "U-1", "auditor", "cli", clock.now);
      const token = await store.createLoginToken(ORG, "U-1", "cli", clock.now);
      const preview = await request(`/login?token=${token}`);
      expect(preview.status).toBe(200);
      expect(preview.text).toContain('method="post"');
      // 预览之后令牌仍可用
      const posted = await request("/login", form({ token }));
      expect(posted.status).toBe(303);
      expect(posted.headers.get("location")).toBe("/");
      const cookieHeader = posted.cookies.map((line) => line.split(";")[0] ?? "").join("; ");
      // / 按角色分流：auditor → /audit
      const root = await request("/", { cookie: cookieHeader });
      expect(root.headers.get("location")).toBe("/audit");
      const cookies = posted.cookies.join("\n");
      expect(cookies).toContain(`${SESSION_COOKIE}=`);
      expect(cookies).toMatch(/HttpOnly/);
      expect(cookies).toMatch(/Secure/);
      expect(cookies).toMatch(/SameSite=Strict/);
    });

    it("令牌错误、重复使用：401；没有角色：403", async () => {
      expect((await request("/login", form({ token: "x".repeat(43) }))).status).toBe(401);
      const { cookie } = await login("U-1", ["auditor"]);
      expect(cookie).not.toBe("");
      const noRole = await store.createLoginToken(ORG, "U-norole", "cli", clock.now);
      expect((await request("/login", form({ token: noRole }))).status).toBe(403);
    });

    it("未登录访问审计：跳登录页", async () => {
      const response = await request("/audit");
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe("/login");
    });

    it("空闲 30 分钟后会话失效", async () => {
      const { cookie } = await login("U-1", ["auditor"]);
      expect((await request("/audit", { cookie })).status).toBe(200);
      clock.now = new Date(clock.now.getTime() + SESSION_IDLE_MS + 1000);
      expect((await request("/audit", { cookie })).status).toBe(303);
    });

    it("撤销角色：已登录的会话立即失效", async () => {
      const { cookie } = await login("U-1", ["auditor"]);
      await store.revokeRole(ORG, "U-1", "auditor", "cli", clock.now);
      expect((await request("/audit", { cookie })).status).toBe(303);
    });

    it("只有 admin 没有 auditor：审计页 403；登录后的首页分流到员工页（R10-13）", async () => {
      const { cookie } = await login("U-2", ["admin"]);
      expect((await request("/audit", { cookie })).status).toBe(403);
      expect((await request("/", { cookie })).headers.get("location")).toBe("/employees");
    });

    it("退出：没有 CSRF 令牌 403；带上才成功，之后会话失效", async () => {
      const { cookie, csrf } = await login("U-1", ["auditor"]);
      expect(csrf).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect((await request("/logout", { ...form({}), cookie })).status).toBe(403);
      expect((await request("/logout", { ...form({ csrf: "y".repeat(43) }), cookie })).status).toBe(403);
      const ok = await request("/logout", { ...form({ csrf }), cookie });
      expect(ok.status).toBe(303);
      expect((await request("/audit", { cookie })).status).toBe(303);
    });

    it("跨站 Origin 的 POST：403", async () => {
      await store.grantRole(ORG, "U-1", "auditor", "cli", clock.now);
      const token = await store.createLoginToken(ORG, "U-1", "cli", clock.now);
      const response = await request("/login", form({ token }, "https://evil.example"));
      expect(response.status).toBe(403);
      // 被拒的请求没有消耗令牌
      expect(await store.redeemLoginToken(token, clock.now)).not.toBeNull();
    });

    it("Host 不对：421（DNS 重绑定防护）", async () => {
      const response = await request("/audit", { headers: { host: "evil.example" } });
      expect(response.status).toBe(421);
    });

    it("登录限速：每分钟 10 次", async () => {
      const statuses: number[] = [];
      for (let index = 0; index < 12; index += 1) {
        statuses.push((await request("/login", form({ token: "z".repeat(43) }))).status);
      }
      expect(statuses.slice(0, 10).every((status) => status === 401)).toBe(true);
      expect(statuses.at(-1)).toBe(429);
    });
  });

  describe("审计查看", () => {
    it("安全响应头", async () => {
      const { cookie } = await login("U-1", ["auditor"]);
      const response = await request("/audit", { cookie });
      expect(response.headers.get("content-security-policy")).toContain("default-src 'self'");
      expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      expect(response.headers.get("x-frame-options")).toBe("DENY");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    });

    it("只显示本组织的记录", async () => {
      await seedAudit(2);
      await seedAudit(1, { orgId: OTHER_ORG, actorId: "U-OTHER", traceId: "trc_other" });
      const { cookie } = await login("U-1", ["auditor"]);
      const response = await request("/audit", { cookie });
      expect(response.text).toContain("trc_seed_0");
      expect(response.text).not.toContain("U-OTHER");
      // 别的组织的 trace 也查不到
      const trace = await request("/audit/trace/trc_other", { cookie });
      expect(trace.text).not.toContain("U-OTHER");
    });

    it("翻页：游标连续、不重复不遗漏（同一毫秒多条）", async () => {
      const total = AUDIT_PAGE_SIZE * 2 + 7;
      await seedAudit(total);
      const { cookie } = await login("U-1", ["auditor"]);
      const seen: string[] = [];
      let path = "/audit";
      for (let pageIndex = 0; pageIndex < 5; pageIndex += 1) {
        const response = await request(path, { cookie });
        seen.push(...[...response.text.matchAll(/>(trc_seed_\d+)</g)].map((match) => match[1] ?? ""));
        const next = /href="(\/audit\?[^"]*after=[^"]+)"/.exec(response.text)?.[1];
        if (next === undefined) {
          break;
        }
        path = next.replace(/&amp;/g, "&");
      }
      expect(seen).toHaveLength(total);
      expect(new Set(seen).size).toBe(total);
    }, 30_000);

    it("筛选：按决定、原因码、员工", async () => {
      await seedAudit(3);
      await seedAudit(1, { actorId: "U-1002", decision: "deny", reasonCode: "FORBIDDEN", traceId: "trc_deny", resultStatus: "rejected" });
      const { cookie } = await login("U-1", ["auditor"]);
      const denied = await request("/audit?decision=deny&reason=FORBIDDEN", { cookie });
      expect(denied.text).toContain("trc_deny");
      expect(denied.text).not.toContain("trc_seed_0");
      const byActor = await request("/audit?actor=U-1002", { cookie });
      expect(byActor.text).toContain("trc_deny");
    });

    it("不合规的筛选条件：400 并提示，不查库", async () => {
      const { cookie } = await login("U-1", ["auditor"]);
      const response = await request("/audit?from=2026-13-01", { cookie });
      expect(response.status).toBe(400);
      expect(response.text).toContain("开始日期格式");
    });

    it("审计里的恶意内容被转义（XSS）", async () => {
      await seedAudit(1, {
        reasonDetail: `<script>alert(1)</script>"><img src=x onerror=alert(1)>`,
        resourceId: "<b>x</b>",
      });
      const { cookie } = await login("U-1", ["auditor"]);
      const response = await request("/audit", { cookie });
      expect(response.text).not.toContain("<script>alert");
      expect(response.text).not.toContain("<img src=x");
      expect(response.text).toContain("&lt;script&gt;");
    });

    it("导出 CSV：公式注入被中和；导出动作写进 admin_events", async () => {
      await seedAudit(1, { reasonDetail: "=HYPERLINK(\"http://evil\")" });
      const { cookie } = await login("U-1", ["auditor"]);
      const response = await request("/audit/export.csv", { cookie });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/csv");
      expect(response.text.startsWith("\uFEFF")).toBe(true);
      expect(response.text).toContain(`"'=HYPERLINK(""http://evil"")"`);
      const events = await activePool().query<{ action: string; admin_subject_id: string }>(
        "SELECT action, admin_subject_id FROM admin_events WHERE action = 'audit.export'",
      );
      expect(events.rows.some((row) => row.admin_subject_id === "U-1")).toBe(true);
    });

    it("trace 页：同一次调用的尝试与结果都在", async () => {
      await seedAudit(1, { traceId: "trc_pair", phase: "attempt", resultStatus: "pending" });
      await seedAudit(1, { traceId: "trc_pair", phase: "outcome" });
      const { cookie } = await login("U-1", ["auditor"]);
      const response = await request("/audit/trace/trc_pair", { cookie });
      expect(response.text).toContain("尝试");
      expect(response.text).toContain("结果");
      expect((await request("/audit/trace/%3Cx%3E", { cookie })).status).toBe(400);
    });

    it("日志里没有令牌和会话 ID", async () => {
      const { cookie, csrf } = await login("U-1", ["auditor"]);
      await request("/audit", { cookie });
      const joined = logs.join("\n");
      const sessionId = cookie.split("; ").find((pair) => pair.startsWith(`${SESSION_COOKIE}=`))?.split("=")[1] ?? "";
      expect(sessionId).not.toBe("");
      expect(joined).not.toContain(sessionId);
      expect(joined).not.toContain(csrf);
    });
  });
});
