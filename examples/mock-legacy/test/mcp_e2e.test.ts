/**
 * 端到端：模拟 Obot 注入归属头后调用 MCP 工具。
 *
 * 对应 poc-python-final:poc/tests/test_mcp_e2e.py（11 项）。
 *
 * 与 Python 版的两处差别（都在迁移计划里有登记）：
 *   - D-03：两条依赖 FastMCP 内部结构（`_tool_manager`）的用例，改为通过 SDK 客户端
 *     经 InMemoryTransport 列工具来断言；
 *   - D-17：Python 里 app.call 直连适配器，这里走 GatewayPort，因此有超时与审计。
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  Forbidden,
  memoryEvents,
  GroupPolicy,
  PorticoMcpApp,
  ValidationError,
  buildMcpServer,
  headersFromExtra,
  main,
  resolveInvocation,
} from "@portico/runtime";

import { createDemoApp } from "../src/mcp-demo.ts";
import type { CapabilityContract } from "@portico/contract";
import type { AuditSink } from "@portico/runtime";

import { NOV_RANGE, REPO_ROOT, makeWorld } from "./fixtures.ts";

const SECRET = "e2e-secret-value-1234";

function makeApp(): PorticoMcpApp {
  return createDemoApp({ gatewaySecret: SECRET, orgId: "org-demo" });
}

function hdr(user: string, groups: string): Record<string, string> {
  return {
    "x-portico-gateway-secret": SECRET,
    "x-obot-user-id": user,
    "x-obot-user-name": user,
    "x-obot-idp-groups": groups,
  };
}

interface ErpRow {
  readonly order_id: string;
  readonly region: string;
}

function rowsOf(result: { readonly result: Readonly<Record<string, unknown>> }): ErpRow[] {
  return result.result["rows"] as ErpRow[];
}

describe("test_mcp_e2e.py", () => {
  it("test_two_sales_see_different_orders", async () => {
    const app = makeApp();
    const south = app.actorFromHeaders(hdr("U-1001", "portico-sales-south"));
    const north = app.actorFromHeaders(hdr("U-1002", "portico-sales-north"));

    const rowsSouth = rowsOf(await app.call(south, "erp.order.search", NOV_RANGE));
    const rowsNorth = rowsOf(await app.call(north, "erp.order.search", NOV_RANGE));

    expect(new Set(rowsSouth.map((row) => row.region))).toEqual(new Set(["south-china"]));
    expect(new Set(rowsNorth.map((row) => row.region))).toEqual(new Set(["north-china"]));

    const idsSouth = new Set(rowsSouth.map((row) => row.order_id));
    expect(rowsNorth.some((row) => idsSouth.has(row.order_id))).toBe(false);
  });

  it("test_cross_region_request_denied", async () => {
    const app = makeApp();
    const south = app.actorFromHeaders(hdr("U-1001", "portico-sales-south"));

    await expect(
      app.call(south, "erp.order.search", { ...NOV_RANGE, region: "north-china" }),
    ).rejects.toBeInstanceOf(Forbidden);
  });

  it("test_paging_through_mcp_app", async () => {
    // 经 MCP 层翻页：游标在 MCP 调用之间往返后依然有效，且换组后不能沿用。
    const app = makeApp();
    const south = app.actorFromHeaders(hdr("U-1001", "portico-sales-south"));
    const base = { ...NOV_RANGE, page_size: 8 };

    const first = await app.call(south, "erp.order.search", base);
    const firstCursor = first.result["next_cursor"];
    expect(firstCursor).not.toBeNull();

    const second = await app.call(south, "erp.order.search", { ...base, cursor: firstCursor });

    const firstIds = new Set(rowsOf(first).map((row) => row.order_id));
    const secondRows = rowsOf(second);
    expect(secondRows.some((row) => firstIds.has(row.order_id))).toBe(false);
    expect(new Set(secondRows.map((row) => row.region))).toEqual(new Set(["south-china"]));

    const north = app.actorFromHeaders(hdr("U-1002", "portico-sales-north"));
    await expect(
      app.call(north, "erp.order.search", { ...base, cursor: firstCursor }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("test_mcp_tool_accepts_cursor", async () => {
    // D-03：原用例读 FastMCP 的 _tool_manager。这里改用 SDK 客户端列出工具，
    // 断言的还是同一件事——工具确实暴露了 cursor 这个参数。
    const app = makeApp();
    const tools = await listToolsViaClient(app);
    const tool = tools.find((candidate) => candidate.name === "erp_order_search");

    expect(tool).toBeDefined();
    const properties = (tool?.inputSchema["properties"] ?? {}) as Record<string, unknown>;
    expect(Object.hasOwn(properties, "cursor")).toBe(true);
  });

  it("test_readonly_group_cannot_write", async () => {
    const app = makeApp();
    const reader = app.actorFromHeaders(hdr("U-3001", "portico-readonly"));

    await expect(
      app.call(
        reader,
        "crm.customer.update_note",
        { customer_id: "C-1001", note: "x", expected_version: 3 },
        { idempotencyKey: "k" },
      ),
    ).rejects.toBeInstanceOf(Forbidden);
  });

  it("test_capability_listing_respects_groups", () => {
    const app = makeApp();
    const reader = app.actorFromHeaders(hdr("U-3001", "portico-readonly"));

    const visible = app.listCapabilities(reader).map((summary) => summary.capability_id);

    expect(visible).toContain("erp.order.search");
    expect(visible).not.toContain("crm.customer.update_note");
  });

  it("test_permission_without_scope_dimension_hides_capability", async () => {
    // 有权限点但缺数据维度 → 能力不出现。fail-closed 的正面验证。
    // 这不是故障：一个"有 erp.order.read 但没有任何区域范围"的人，
    // 如果能力可见，他调用时就会拿到全量数据。
    const app = makeApp();
    app.bridge.setGroupPolicy(
      "portico-noscope",
      new GroupPolicy({ permissions: ["erp.order.read"], scope: {} }),
    );
    const actor = app.actorFromHeaders(hdr("U-4001", "portico-noscope"));

    expect(app.listCapabilities(actor)).toEqual([]);
    await expect(app.call(actor, "erp.order.search", NOV_RANGE)).rejects.toBeInstanceOf(Forbidden);
  });

  it("test_write_succeeds_for_owner_group", async () => {
    // U-1001 拥有 C-1001，可以写自己的客户。
    const app = makeApp();
    const sales = app.actorFromHeaders(hdr("U-1001", "portico-sales-south"));

    const result = await app.call(
      sales,
      "crm.customer.update_note",
      { customer_id: "C-1001", note: "跟进完成", expected_version: 3 },
      { idempotencyKey: "mcp-k1" },
    );

    expect(result.result["new_version"]).toBe(4);
  });

  it("test_writing_other_users_customer_is_denied", async () => {
    // U-1001 想改 U-1002 的客户，即便同在销售体系也不行。
    const app = makeApp();
    const sales = app.actorFromHeaders(hdr("U-1001", "portico-sales-north"));

    await expect(
      app.call(
        sales,
        "crm.customer.update_note",
        { customer_id: "C-1002", note: "越权", expected_version: 1 },
        { idempotencyKey: "mcp-k2" },
      ),
    ).rejects.toBeInstanceOf(Forbidden);
  });

  it("test_missing_secret_env_fails_loudly", async () => {
    // 没配密钥就启动 = 任何人都能伪造身份，必须拒绝启动而不是默认放行。
    // D-04：Python 用 monkeypatch.delenv，这里用 vi.stubEnv。
    vi.stubEnv("PORTICO_GATEWAY_SECRET", "");
    try {
      expect(await main({ buildApp: () => makeApp() })).toBe(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("缺密钥时进程真的以退出码 1 结束（不只返回 1）", async () => {
    // main() 返回 1 只是函数契约；这里跑真实进程，确认 process.exitCode 被设上。
    //
    // 必须带超时与 kill：一旦回归导致服务真的启动起来，子进程会一直监听端口，
    // 测试挂到 vitest 超时，还会留下孤儿进程（评审第 5 轮 §6）。
    const scriptPath = join(REPO_ROOT, "scripts", "mcp-server.ts");
    const env = { ...process.env };
    delete env["PORTICO_GATEWAY_SECRET"];
    // 这条测"缺密钥"本身；数据库相关的情形在下一条用例里单独测
    delete env["PORTICO_DATABASE_URL"];
    // 万一回归导致服务真的启动起来，用一个高位端口，不占用开发机上的 8099。
    // 这里不能写 "0"：D-35 起 PORTICO_PORT 只接受 1–65535（随机端口只走
    // startMcpServer({ port: 0 }) 这个参数）。写 0 会让进程在配置阶段就退出，
    // "stderr 含 PORTICO_GATEWAY_SECRET" 那条断言就失去区分力了。
    env["PORTICO_PORT"] = "18099";

    const result = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [scriptPath], { env, stdio: ["ignore", "pipe", "pipe"] });
      let stderr = "";
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        child.kill("SIGKILL");
        reject(new Error("子进程 10 秒内没有退出——缺密钥时本应立即以退出码 1 结束"));
      }, 10_000);

      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.once("error", (error) => {
        settled = true;
        clearTimeout(timer);
        reject(error);
      });
      child.once("exit", (code) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve({ code, stderr });
      });
    });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("PORTICO_GATEWAY_SECRET");
  }, 15_000);

  it("缺密钥时不去连数据库：即使配置的库不可达，也立刻以退出码 1 结束", async () => {
    // 第 9 轮复核：mcp-server.ts 原来先开数据库再校验密钥，而且启动失败时不关连接池，
    // 配置了 PORTICO_DATABASE_URL 的环境里缺密钥，进程会一直挂着不退出。
    //
    // 这里把库指向一个不可路由的地址（10.255.255.1）：一旦脚本还在先连库，
    // 就会卡到建连超时（5 秒）甚至更久，下面的耗时断言就会失败。
    const scriptPath = join(REPO_ROOT, "scripts", "mcp-server.ts");
    const password = "NeverPrinted9";
    const env = { ...process.env };
    delete env["PORTICO_GATEWAY_SECRET"];
    env["PORTICO_DATABASE_URL"] = `postgresql://u:${password}@10.255.255.1:5432/x`;
    env["PORTICO_PORT"] = "18099";

    const started = Date.now();
    const result = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [scriptPath], { env, stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        child.kill("SIGKILL");
        reject(new Error("子进程 15 秒内没有退出——缺密钥时本应立即以退出码 1 结束"));
      }, 15_000);

      child.stdout.on("data", (chunk: Buffer) => {
        output += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        output += chunk.toString("utf8");
      });
      child.once("error", (error) => {
        settled = true;
        clearTimeout(timer);
        reject(error);
      });
      child.once("exit", (code) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve({ code, output });
      });
    });
    const elapsedMs = Date.now() - started;

    expect(result.code).toBe(1);
    expect(result.output).toContain("PORTICO_GATEWAY_SECRET");
    // 没有去连库：比建连超时（5 秒）快得多
    expect(elapsedMs, `耗时 ${String(elapsedMs)}ms，说明还是先去连了数据库`).toBeLessThan(4_000);
    // 无论走到哪一步，口令都不能出现在输出里
    expect(result.output).not.toContain(password);
  }, 20_000);

  it("test_mcp_tools_are_registered", async () => {
    // D-03：原用例读 FastMCP 的内部 tool manager。这里走 SDK 客户端的 tools/list。
    const app = makeApp();
    const tools = await listToolsViaClient(app);
    const names = new Set(tools.map((tool) => tool.name));

    expect(
      ["list_capabilities", "erp_order_search", "crm_customer_update_note"].every((name) =>
        names.has(name),
      ),
    ).toBe(true);
  });
});

interface ListedTool {
  readonly name: string;
  readonly inputSchema: Record<string, unknown>;
}

/** 用 SDK 客户端经 InMemoryTransport 列工具（D-03）。 */
async function listToolsViaClient(app: PorticoMcpApp): Promise<ListedTool[]> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = buildMcpServer(app);
  await server.connect(serverTransport);

  const client = new Client({ name: "portico-test", version: "0.0.0" });
  await client.connect(clientTransport);

  try {
    const result = await client.listTools();
    // SDK 返回的工具定义里 inputSchema 一定有；按结构取出名称与 schema
    return result.tools.map((tool) => ({
      name: tool.name,
      inputSchema: tool.inputSchema,
    }));
  } finally {
    await client.close();
    await server.close();
  }
}

// ---- D-17 / D-21 / D-22 的锁定测试 ----

describe("D-17 工具调用经网关", () => {
  it("工具调用的结果与审计都来自网关，不是适配器直连", async () => {
    const app = makeApp();
    const actor = app.actorFromHeaders(hdr("U-1001", "portico-sales-south"));

    await app.call(actor, "erp.order.search", NOV_RANGE);

    // 直连适配器不会有审计；有审计就说明走的是 LocalGateway
    const auditor = (app.gateway as unknown as { auditor: AuditSink }).auditor;
    expect(memoryEvents(auditor).length).toBeGreaterThan(0);
  });

  it("无权限时网关的拒绝理由仍然是隐藏消息（不泄露目录）", async () => {
    const app = makeApp();
    const reader = app.actorFromHeaders(hdr("U-3001", "portico-readonly"));

    const error = await app
      .call(reader, "crm.customer.update_note", {
        customer_id: "C-1001",
        note: "x",
        expected_version: 3,
      })
      .catch((cause: unknown) => cause);

    expect((error as Error).message).toBe("能力不存在或无权访问");
  });
});

/** 取契约；取不到直接让用例失败，不用非空断言。 */
function contractOf(app: PorticoMcpApp, capabilityId: string): CapabilityContract {
  const contract = app.registry.latest(capabilityId);
  if (contract === null) {
    throw new Error(`注册中心里没有能力：${capabilityId}`);
  }
  return contract;
}

describe("D-22 幂等键是传输层参数", () => {
  it("只对有副作用的能力注入 idempotency_key", () => {
    const app = makeApp();

    const erpSchema = app.inputSchemaFor(contractOf(app, "erp.order.search"));
    const crmSchema = app.inputSchemaFor(contractOf(app, "crm.customer.update_note"));

    const erpProps = erpSchema["properties"] as Record<string, unknown>;
    const crmProps = crmSchema["properties"] as Record<string, unknown>;
    expect(Object.hasOwn(erpProps, "idempotency_key")).toBe(false);
    expect(Object.hasOwn(crmProps, "idempotency_key")).toBe(true);
    expect(crmSchema["required"]).toContain("idempotency_key");
  });

  it("幂等键在交给网关之前被剥离，业务参数与契约 schema 一一对应", () => {
    const app = makeApp();
    const crm = contractOf(app, "crm.customer.update_note");

    const resolved = resolveInvocation(crm, {
      customer_id: "C-1001",
      note: "x",
      expected_version: 3,
      idempotency_key: "k-1",
    });

    expect(resolved.params).toEqual({ customer_id: "C-1001", note: "x", expected_version: 3 });
    expect(resolved.idempotencyKey).toBe("k-1");
  });

  it("幂等键不是字符串时按缺少处理（交给网关拒绝）", () => {
    const app = makeApp();
    const crm = contractOf(app, "crm.customer.update_note");

    const resolved = resolveInvocation(crm, {
      customer_id: "C-1001",
      note: "x",
      expected_version: 3,
      idempotency_key: 42,
    });

    expect(resolved.idempotencyKey).toBeNull();
    expect(Object.hasOwn(resolved.params, "idempotency_key")).toBe(false);
  });
});

describe("MCP 层的错误形状", () => {
  it("缺少 HTTP 上下文时抛 ValidationError（不是 500）", () => {
    expect(() => headersFromExtra({})).toThrow(ValidationError);
  });

  it("mock-legacy 的夹具与 MCP 示例用的是同一份 specs", () => {
    // 防呆：示例接线读的 specs 与测试夹具读的是同一份文件
    const world = makeWorld();
    const app = makeApp();

    expect(app.registry.latest("erp.order.search")?.raw).toEqual(
      world.registry.latest("erp.order.search")?.raw,
    );
  });
});
