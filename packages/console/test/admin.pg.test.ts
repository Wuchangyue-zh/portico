/**
 * C3 与真实 Postgres（临时 schema）：replacePolicy 的语义，以及管理页面的端到端流程。
 *
 * 所有写操作都要走"表单 → 草稿预览 → 确认"，这里逐条验证：角色、CSRF、草稿绑定会话、
 * 乐观锁（编辑时和确认时两处）、XSS 转义、写库与操作记录。
 */
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import type { Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { buildDemoRegistry } from "@portico/mock-legacy";
import { StorePool, migrate } from "@portico/store-postgres";

import {
  CSRF_COOKIE,
  ConsoleStore,
  PolicyConflictError,
  createConsoleServer,
  importPolicy,
  parsePolicyFile,
  policyFileToJson,
  readPolicy,
  replacePolicy,
  setSubjectStatus,
  type PolicyFile,
} from "../src/index.ts";

const DSN = process.env["PORTICO_TEST_DATABASE_URL"] ?? "";
const REQUIRE = process.env["PORTICO_REQUIRE_DB_TESTS"] === "1";
const ENABLED = DSN !== "";

if (!ENABLED && REQUIRE) {
  throw new Error("PORTICO_REQUIRE_DB_TESTS=1 但 PORTICO_TEST_DATABASE_URL 未设置：Postgres 测试必须真的运行");
}

const SCHEMA = `portico_test_admin_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
const ORG = "org-demo";
const DEMO_RAW: unknown = JSON.parse(
  readFileSync(join(import.meta.dirname, "..", "..", "..", "examples", "mock-legacy", "policy.demo.json"), "utf8"),
);

let pool: StorePool | undefined;
let store: ConsoleStore;
let server: Server | undefined;
let base = "";
let host = "";
const clock = { now: new Date("2026-12-02T02:00:00Z") };

const maybeDescribe = ENABLED ? describe : describe.skip;

function activePool(): StorePool {
  if (pool === undefined) {
    throw new Error("连接池未初始化");
  }
  return pool;
}

interface Reply {
  readonly status: number;
  readonly text: string;
  readonly location: string | null;
  readonly cookies: string[];
}

function request(path: string, options: { method?: string; body?: string; cookie?: string; origin?: string } = {}): Promise<Reply> {
  const headers: Record<string, string> = { host };
  if (options.cookie !== undefined) {
    headers["cookie"] = options.cookie;
  }
  const body = options.body ?? "";
  if (options.method === "POST") {
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers["origin"] = options.origin ?? `http://${host}`;
    headers["content-length"] = String(Buffer.byteLength(body));
  }
  return new Promise((resolve, reject) => {
    const req = httpRequest(`${base}${path}`, { method: options.method ?? "GET", headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        resolve({
          status: res.statusCode ?? 0,
          text: Buffer.concat(chunks).toString("utf8"),
          location: typeof res.headers.location === "string" ? res.headers.location : null,
          cookies: res.headers["set-cookie"] ?? [],
        });
      });
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(body);
  });
}

interface Login {
  readonly cookie: string;
  readonly csrf: string;
}

async function login(subjectId: string, roles: readonly ("admin" | "auditor" | "operator")[]): Promise<Login> {
  for (const role of roles) {
    await store.grantRole(ORG, subjectId, role, "cli", clock.now);
  }
  const token = await store.createLoginToken(ORG, subjectId, "cli", clock.now);
  const reply = await request("/login", { method: "POST", body: new URLSearchParams({ token }).toString() });
  expect(reply.status).toBe(303);
  const pairs = reply.cookies.map((line) => line.split(";")[0] ?? "");
  const csrf = pairs.find((pair) => pair.startsWith(`${CSRF_COOKIE}=`))?.slice(CSRF_COOKIE.length + 1) ?? "";
  return { cookie: pairs.join("; "), csrf };
}

async function post(who: Login, path: string, fields: [string, string][], withCsrf = true): Promise<Reply> {
  const params = new URLSearchParams(fields);
  if (withCsrf) {
    params.append("csrf", who.csrf);
  }
  return request(path, { method: "POST", body: params.toString(), cookie: who.cookie });
}

async function revision(): Promise<string> {
  return String((await readPolicy(activePool(), ORG)).revision);
}

/** 提交表单 → 拿到草稿地址。 */
async function propose(who: Login, path: string, fields: [string, string][]): Promise<string> {
  const reply = await post(who, path, [["base", await revision()], ...fields]);
  expect(reply.status, reply.text.slice(0, 300)).toBe(303);
  expect(reply.location).toMatch(/^\/changes\/[A-Za-z0-9_-]{43}$/);
  return reply.location ?? "";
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

function demo(): PolicyFile {
  return parsePolicyFile(DEMO_RAW);
}

maybeDescribe("C3：管理页面（临时 schema）", () => {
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
      registry: buildDemoRegistry(),
      now: () => clock.now,
      loginAttemptsPerMinute: 1000,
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
    await activePool().query(
      `TRUNCATE group_members, group_permissions, group_scopes, subject_accounts, policy_groups, subjects,
                capability_overrides, policy_revisions, policy_snapshots, console_roles, console_sessions,
                console_login_tokens, admin_events`,
    );
    await importPolicy(activePool(), ORG, demo(), "cli", clock.now);
  });

  describe("replacePolicy", () => {
    it("没有差异：返回 null，不写快照", async () => {
      const { revision: before } = await readPolicy(activePool(), ORG);
      expect(await replacePolicy(activePool(), ORG, demo(), before, "U-admin", clock.now, "policy.test")).toBeNull();
      expect((await readPolicy(activePool(), ORG)).revision).toBe(before);
    });

    it("版本号不对：PolicyConflictError，库不变", async () => {
      const { revision: before, policy } = await readPolicy(activePool(), ORG);
      const target = { ...policy, disabledCapabilities: new Map([["erp.order.search", "x"]]) };
      await expect(replacePolicy(activePool(), ORG, target, before - 1, "U-admin", clock.now, "policy.test")).rejects.toThrow(
        PolicyConflictError,
      );
      expect((await readPolicy(activePool(), ORG)).policy.disabledCapabilities.size).toBe(0);
    });

    it("一次保存里把平台账号从 A 挪给 B：不撞主键", async () => {
      const { revision: r1, policy } = await readPolicy(activePool(), ORG);
      const withAccount: PolicyFile = {
        ...policy,
        employees: policy.employees.map((employee) =>
          employee.subjectId === "U-1001" ? { ...employee, accounts: { wecom: "shared" } } : employee,
        ),
      };
      await replacePolicy(activePool(), ORG, withAccount, r1, "U-admin", clock.now, "policy.test");
      const { revision: r2, policy: p2 } = await readPolicy(activePool(), ORG);
      const moved: PolicyFile = {
        ...p2,
        employees: p2.employees.map((employee) =>
          employee.subjectId === "U-1001"
            ? { ...employee, accounts: {} }
            : employee.subjectId === "U-1002"
              ? { ...employee, accounts: { wecom: "shared" } }
              : employee,
        ),
      };
      expect(await replacePolicy(activePool(), ORG, moved, r2, "U-admin", clock.now, "policy.test")).not.toBeNull();
      const after = (await readPolicy(activePool(), ORG)).policy;
      expect(after.employees.find((employee) => employee.subjectId === "U-1002")?.accounts.wecom).toBe("shared");
      expect(after.employees.find((employee) => employee.subjectId === "U-1001")?.accounts.wecom).toBeUndefined();
    });

    it("目标里没有的员工：停用并清空组与账号，记录保留；删组时成员关系一起去掉", async () => {
      const { revision: r1, policy } = await readPolicy(activePool(), ORG);
      const groups = new Map(policy.groups);
      groups.delete("portico-sales-north");
      const target: PolicyFile = {
        ...policy,
        groups,
        employees: policy.employees.filter((employee) => employee.subjectId !== "U-1002"),
      };
      await replacePolicy(activePool(), ORG, target, r1, "U-admin", clock.now, "policy.test");
      const after = (await readPolicy(activePool(), ORG)).policy;
      expect(after.groups.has("portico-sales-north")).toBe(false);
      expect(after.employees.find((employee) => employee.subjectId === "U-1002")).toEqual({
        subjectId: "U-1002",
        name: "华北销售",
        status: "disabled",
        groups: [],
        accounts: {},
      });
    });
  });

  describe("角色与 CSRF", () => {
    it("只有 auditor：管理页面 403；能力页只读、操作记录可看", async () => {
      const auditor = await login("U-aud", ["auditor"]);
      for (const path of ["/employees", "/groups", "/simulate", "/history"]) {
        expect((await request(path, { cookie: auditor.cookie })).status, path).toBe(403);
      }
      const capabilities = await request("/capabilities", { cookie: auditor.cookie });
      expect(capabilities.status).toBe(200);
      expect(capabilities.text).not.toContain('action="/capabilities/disable"');
      expect((await request("/admin-events", { cookie: auditor.cookie })).status).toBe(200);
      expect((await post(auditor, "/employees/save", [["base", await revision()]])).status).toBe(403);
    });

    it("没有 CSRF 令牌的写请求：403，库不变", async () => {
      const admin = await login("U-adm", ["admin"]);
      const before = await revision();
      const reply = await post(admin, "/capabilities/disable", [["base", before], ["capability", "erp.order.search"], ["reason", "x"]], false);
      expect(reply.status).toBe(403);
      expect(await revision()).toBe(before);
    });
  });

  describe("员工", () => {
    it("列表显示实际权限与范围；编辑 → 预览 → 确认写库并记操作", async () => {
      const admin = await login("U-adm", ["admin", "auditor"]);
      const list = await request("/employees", { cookie: admin.cookie });
      expect(list.status).toBe(200);
      expect(list.text).toContain("U-1001");
      expect(list.text).toContain("region=south-china");

      const draft = await propose(admin, "/employees/save", [
        ["mode", "edit"],
        ["subject_id", "U-1001"],
        ["name", "华南销售"],
        ["status", "active"],
        ["groups", "portico-sales-south"],
        ["groups", "portico-readonly"],
      ]);
      const preview = await request(draft, { cookie: admin.cookie });
      expect(preview.text).toContain("组 增加：portico-readonly");
      expect(preview.text).toContain("影响 1 名员工");
      // 预览阶段没有写库
      expect((await readPolicy(activePool(), ORG)).policy.employees.find((employee) => employee.subjectId === "U-1001")?.groups).toEqual([
        "portico-sales-south",
      ]);

      const applied = await post(admin, `${draft}/apply`, []);
      expect(applied.status).toBe(303);
      expect(applied.location).toBe("/employees");
      const after = await readPolicy(activePool(), ORG);
      expect(after.policy.employees.find((employee) => employee.subjectId === "U-1001")?.groups).toEqual([
        "portico-readonly",
        "portico-sales-south",
      ]);

      const events = await activePool().query<{ admin_subject_id: string }>(
        "SELECT admin_subject_id FROM admin_events WHERE action = 'policy.employee_update'",
      );
      expect(events.rows.map((row) => row.admin_subject_id)).toEqual(["U-adm"]);
      // 草稿用过就作废
      expect((await post(admin, `${draft}/apply`, [])).status).toBe(404);
    });

    it("R10-08：编辑已有员工时表单里的平台账号被忽略，库里的账号不变", async () => {
      const admin = await login("U-adm", ["admin"]);
      const { revision: r1, policy } = await readPolicy(activePool(), ORG);
      await replacePolicy(
        activePool(),
        ORG,
        {
          ...policy,
          employees: policy.employees.map((employee) =>
            employee.subjectId === "U-1001" ? { ...employee, accounts: { wecom: "zhangsan" } } : employee,
          ),
        },
        r1,
        "cli",
        clock.now,
        "policy.account_update",
      );
      const form = await request("/employees/U-1001", { cookie: admin.cookie });
      expect(form.text).not.toContain('name="wecom"');
      expect(form.text).toContain("pnpm console:account");

      // 伪造表单：带上 wecom 字段把账号改成自己的
      const draft = await propose(admin, "/employees/save", [
        ["mode", "edit"],
        ["subject_id", "U-1001"],
        ["name", "华南销售（改）"],
        ["status", "active"],
        ["wecom", "admin-self"],
        ["groups", "portico-sales-south"],
      ]);
      const preview = await request(draft, { cookie: admin.cookie });
      expect(preview.text).not.toContain("平台账号");
      await post(admin, `${draft}/apply`, []);
      const after = (await readPolicy(activePool(), ORG)).policy.employees.find((employee) => employee.subjectId === "U-1001");
      expect(after?.accounts.wecom).toBe("zhangsan");
      expect(after?.name).toBe("华南销售（改）");
    });

    it("R10-09：页面顶部显示策略使用方状态——没有 Runtime 心跳时警告，有了就不警告", async () => {
      const admin = await login("U-adm", ["admin"]);
      await activePool().query("DELETE FROM policy_consumers");
      const without = await request("/employees", { cookie: admin.cookie });
      expect(without.text).toContain("没有检测到 db 模式的 Runtime");

      const { revision: current } = await readPolicy(activePool(), ORG);
      await activePool().query(
        "INSERT INTO policy_consumers (org_id, consumer, instance, revision, seen_at) VALUES ($1, 'runtime', 'host:1', $2, now())",
        [ORG, current],
      );
      const withRuntime = await request("/employees", { cookie: admin.cookie });
      expect(withRuntime.text).not.toContain("没有检测到 db 模式的 Runtime");
      await activePool().query("DELETE FROM policy_consumers");
    });

    it("草稿绑定会话：同一个人换个会话也打不开", async () => {
      const first = await login("U-adm", ["admin"]);
      const draft = await propose(first, "/capabilities/disable", [["capability", "erp.order.search"], ["reason", "维护"]]);
      const second = await login("U-adm", []);
      expect((await request(draft, { cookie: second.cookie })).status).toBe(404);
      expect((await post(second, `${draft}/apply`, [])).status).toBe(404);
    });

    it("乐观锁：编辑期间别人改过，提交和确认都被拒绝", async () => {
      const admin = await login("U-adm", ["admin"]);
      const stale = await revision();
      await setSubjectStatus(activePool(), ORG, "U-1003", "disabled", "cli", clock.now);
      const reply = await post(admin, "/capabilities/disable", [["base", stale], ["capability", "erp.order.search"], ["reason", "x"]]);
      expect(reply.status).toBe(409);

      const draft = await propose(admin, "/capabilities/disable", [["capability", "erp.order.search"], ["reason", "x"]]);
      await setSubjectStatus(activePool(), ORG, "U-1003", "active", "cli", clock.now);
      expect((await post(admin, `${draft}/apply`, [])).status).toBe(409);
      expect((await readPolicy(activePool(), ORG)).policy.disabledCapabilities.size).toBe(0);
    });

    it("新增员工：姓名里的脚本被转义；不合规的工号回到表单并提示", async () => {
      const admin = await login("U-adm", ["admin"]);
      const name = `<script>alert(1)</script>"><img src=x onerror=alert(1)>`;
      const draft = await propose(admin, "/employees/save", [
        ["mode", "new"],
        ["subject_id", "U-2001"],
        ["name", name],
        ["status", "active"],
        ["groups", "portico-readonly"],
      ]);
      const preview = await request(draft, { cookie: admin.cookie });
      expect(preview.text).not.toContain("<script>alert");
      expect(preview.text).not.toContain("<img src=x");
      await post(admin, `${draft}/apply`, []);
      const list = await request("/employees", { cookie: admin.cookie });
      expect(list.text).toContain("&lt;script&gt;");
      expect(list.text).not.toContain("<script>alert");

      const bad = await post(admin, "/employees/save", [
        ["base", await revision()],
        ["mode", "new"],
        ["subject_id", "U 2002"],
        ["name", "x"],
      ]);
      expect(bad.status).toBe(400);
      expect(bad.text).toContain("subject_id 不合规");
    });
  });

  describe("组与权限", () => {
    it("矩阵：取消勾选 → 预览列出去掉的权限 → 确认生效", async () => {
      const admin = await login("U-adm", ["admin"]);
      const page = await request("/groups", { cookie: admin.cookie });
      // 只保留已勾选的格子，去掉 portico-readonly（第 0 行）的全部权限
      const checked = [...page.text.matchAll(/name="perm" value="(\d+:\d+)" checked/g)].map((match) => match[1] ?? "");
      const kept = checked.filter((cell) => !cell.startsWith("0:"));
      expect(kept.length).toBeLessThan(checked.length);
      const draft = await propose(admin, "/groups/matrix", kept.map((cell) => ["perm", cell] as [string, string]));
      const preview = await request(draft, { cookie: admin.cookie });
      expect(preview.text).toContain("组 portico-readonly：权限 去掉：erp.order.read");
      await post(admin, `${draft}/apply`, []);
      expect((await readPolicy(activePool(), ORG)).policy.groups.get("portico-readonly")?.permissions).toEqual([]);
    });

    it("去掉组的 region 范围：矩阵上标红", async () => {
      const admin = await login("U-adm", ["admin"]);
      const draft = await propose(admin, "/groups/save", [
        ["mode", "edit"],
        ["name", "portico-sales-south"],
        ["description", "华南销售"],
        ["scope_customer_owner", "*"],
        ["scope_region", ""],
      ]);
      await post(admin, `${draft}/apply`, []);
      const page = await request("/groups", { cookie: admin.cookie });
      expect(page.text).toContain("要求数据维度 region");
    });

    it("删除组：成员失去它", async () => {
      const admin = await login("U-adm", ["admin"]);
      const draft = await propose(admin, "/groups/delete", [["name", "portico-sales-north"]]);
      const preview = await request(draft, { cookie: admin.cookie });
      expect(preview.text).toContain("删除组 portico-sales-north");
      await post(admin, `${draft}/apply`, []);
      const after = (await readPolicy(activePool(), ORG)).policy;
      expect(after.groups.has("portico-sales-north")).toBe(false);
      expect(after.employees.find((employee) => employee.subjectId === "U-1002")?.groups).toEqual([]);
    });
  });

  describe("能力、模拟、版本、操作记录", () => {
    it("停用能力需要原因；停用后恢复", async () => {
      const admin = await login("U-adm", ["admin"]);
      expect((await post(admin, "/capabilities/disable", [["base", await revision()], ["capability", "erp.order.search"], ["reason", ""]])).status).toBe(400);
      const draft = await propose(admin, "/capabilities/disable", [["capability", "erp.order.search"], ["reason", "ERP 维护"]]);
      await post(admin, `${draft}/apply`, []);
      expect((await readPolicy(activePool(), ORG)).policy.disabledCapabilities.get("erp.order.search")).toBe("ERP 维护");
      const page = await request("/capabilities", { cookie: admin.cookie });
      expect(page.text).toContain("已停用：ERP 维护");
      const enable = await propose(admin, "/capabilities/enable", [["capability", "erp.order.search"]]);
      await post(admin, `${enable}/apply`, []);
      expect((await readPolicy(activePool(), ORG)).policy.disabledCapabilities.size).toBe(0);
    });

    it("授权模拟：单人结论与原因；全部员工列表", async () => {
      const admin = await login("U-adm", ["admin"]);
      const params = JSON.stringify({ start_date: "2026-11-01", end_date: "2026-11-22", region: "north-china" });
      const one = await request(
        `/simulate?${new URLSearchParams({ subject: "U-1001", capability: "erp.order.search", params }).toString()}`,
        { cookie: admin.cookie },
      );
      expect(one.status).toBe(200);
      expect(one.text).toContain("U-1001：拒绝");
      expect(one.text).toContain("FORBIDDEN");

      const all = await request(`/simulate?${new URLSearchParams({ subject: "", capability: "crm.customer.update_note" }).toString()}`, {
        cookie: admin.cookie,
      });
      expect(all.text).toContain("U-1003");
      expect(all.text).toContain("CAPABILITY_UNAVAILABLE");

      const bad = await request(`/simulate?${new URLSearchParams({ subject: "U-1001", capability: "erp.order.search", params: "[1]" }).toString()}`, {
        cookie: admin.cookie,
      });
      expect(bad.status).toBe(400);
    });

    it("回滚：预览后确认，策略回到导入时的内容", async () => {
      const admin = await login("U-adm", ["admin", "auditor"]);
      const first = (await readPolicy(activePool(), ORG)).revision;
      await setSubjectStatus(activePool(), ORG, "U-1003", "disabled", "cli", clock.now);
      const history = await request("/history", { cookie: admin.cookie });
      expect(history.text).toContain("预览回滚到此版本");
      const draft = await propose(admin, "/history/rollback", [["revision", String(first)]]);
      const preview = await request(draft, { cookie: admin.cookie });
      expect(preview.text).toContain("员工 U-1003：恢复");
      await post(admin, `${draft}/apply`, []);
      expect(policyFileToJson((await readPolicy(activePool(), ORG)).policy)).toEqual(policyFileToJson(demo()));

      const events = await request("/admin-events?action=policy.rollback", { cookie: admin.cookie });
      expect(events.text).toContain("policy.rollback");
      expect(events.text).toContain("员工 U-1003：恢复");
    });
  });
});
