/**
 * 冒烟：用真实 MCP 客户端连上跑起来的 TS 服务，验证它能被 MCP 客户端加载。
 *
 * 对应验收标准 §9 第 3 条的三件事：
 *   1. 列出工具；
 *   2. 一次带身份的调用成功；
 *   3. 一次越权调用被拒。
 *
 * 服务的启动与关闭都在本脚本里做完（对应 poc 里"先手动起服务、再跑 smoke"的两步）：
 *   - 用 0 端口让系统分配，避免与开发机上已跑的服务撞端口；
 *   - 在 finally 里关闭，Windows 与 Linux 行为一致（不依赖 SIGTERM）。
 *
 * 对应 poc-python-final:poc/smoke_mcp.py。
 */
import { createDemoApp } from "@portico/mock-legacy";
import { startMcpServer } from "@portico/runtime";
import { openStoresFromEnv } from "@portico/store-postgres";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const SECRET = process.env["PORTICO_GATEWAY_SECRET"] ?? "smoke-secret-0123456789";
const ORG_ID = "org-demo";

const failures: string[] = [];

function check(condition: boolean, message: string): void {
  if (!condition) {
    failures.push(message);
  }
}

function attribution(user: string, groups: string): Record<string, string> {
  return {
    "x-portico-gateway-secret": SECRET,
    "x-obot-user-id": user,
    "x-obot-user-name": user,
    "x-obot-idp-groups": groups,
  };
}

interface ToolPayload {
  readonly status?: string;
  readonly result?: {
    readonly rows?: { readonly region: string }[];
    readonly new_version?: number;
  };
  readonly error?: { readonly code?: string };
  readonly capabilities?: { readonly capability_id: string }[];
  readonly trace_id?: string;
}

function payloadOf(result: unknown): ToolPayload {
  const content = (result as { content?: { text?: string }[] }).content;
  const text = content?.[0]?.text;
  if (typeof text !== "string") {
    throw new Error("工具返回值里没有文本内容");
  }
  return JSON.parse(text) as ToolPayload;
}

async function withSession<T>(
  url: string,
  headers: Record<string, string>,
  run: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({ name: "portico-smoke", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers },
  });
  await client.connect(transport);
  try {
    return await run(client);
  } finally {
    await client.close();
  }
}

/**
 * 整体时限。SDK 每个请求有 60s 上限，但没有"整个 smoke"的上限：
 * 一个卡住的调用会让 CI 一直等到 job 的 timeout-minutes，期间看不出卡在哪一步。
 * 可用 PORTICO_SMOKE_TIMEOUT_MS 覆盖（测试用）。
 */
const DEFAULT_TIMEOUT_MS = 60_000;

function timeoutMsFromEnv(): number {
  const raw = process.env["PORTICO_SMOKE_TIMEOUT_MS"];
  if (raw === undefined || raw === "") {
    return DEFAULT_TIMEOUT_MS;
  }
  const value = Number(raw);
  // 非法值不回退到默认：静默改时限会让"为什么这条没超时"变成谜
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_TIMEOUT_MS;
}

/** 超时哨兵：与其它错误区分开，只有它走"smoke 超时"那条分支。 */
class SmokeTimeout extends Error {
  constructor() {
    super("smoke 超时");
    this.name = "SmokeTimeout";
  }
}

/**
 * PG 模式：`PORTICO_SMOKE_DB=1` 时先跑迁移，再用 Postgres 落点，最后从
 * audit_events 里按 trace 查出这次调用。默认是内存模式（不碰数据库）。
 *
 * 之所以在 smoke 里自动迁移：这个脚本本来就只对开发/测试库跑（CI 的服务容器、
 * 本地 portico 库），而运行时是不自动迁移的——两件事分开，避免把"运行时能自己
 * 建表"当成可用性保障。
 */
const USE_DB = process.env["PORTICO_SMOKE_DB"] === "1";

const stores = await openStoresFromEnv(process.env, {
  logger: (message: string): void => {
    console.error(message);
  },
  migrateFirst: USE_DB,
});
if (USE_DB && stores.mode !== "postgres") {
  throw new Error("PORTICO_SMOKE_DB=1 但没有配置 PORTICO_DATABASE_URL");
}

const app = createDemoApp({ gatewaySecret: SECRET, orgId: ORG_ID, stores });
const server = await startMcpServer({
  app,
  config: { gatewaySecret: SECRET, orgId: ORG_ID, host: "127.0.0.1", port: 0 },
});

const TIMEOUT_MS = timeoutMsFromEnv();
// AbortSignal.timeout 负责计时；它自己不中断 SDK 的请求，所以超时后靠
// 关闭服务（close 会 closeAllConnections）把在途连接掐掉。
const deadline = AbortSignal.timeout(TIMEOUT_MS);
// 用对象属性而不是 let 布尔：赋值发生在回调里，TS 的控制流分析会把 let 当成
// "此处恒为 false"，lint 的 no-unnecessary-condition 会据此判掉下面的分支。
const state = { timedOut: false };

async function runChecks(): Promise<void> {
  console.log(`服务已启动：${server.url}`);

  // ---- 1. 握手 + 工具列表 ----
  await withSession(server.url, attribution("U-1001", "portico-sales-south"), async (client) => {
    const init = client.getServerVersion();
    console.log(`[1] 握手成功 server=${init?.name ?? "?"} version=${init?.version ?? "?"}`);

    const tools = await client.listTools();
    const names = tools.tools.map((tool) => tool.name).sort();
    console.log(`[2] 工具列表 ${JSON.stringify(names)}`);
    check(names.includes("erp_order_search"), "未暴露 erp_order_search");
    check(
      names.includes("crm_customer_update_note"),
      "未暴露 crm_customer_update_note",
    );
  });

  // ---- 2. 华南销售查单：带身份的调用成功 ----
  await withSession(server.url, attribution("U-1001", "portico-sales-south"), async (client) => {
    const payload = payloadOf(
      await client.callTool({
        name: "erp_order_search",
        arguments: { start_date: "2026-11-01", end_date: "2026-11-22" },
      }),
    );
    const regions = [...new Set((payload.result?.rows ?? []).map((row) => row.region))].sort();
    console.log(`[3] 华南销售 → 区域=${JSON.stringify(regions)} 行数=${String(payload.result?.rows?.length ?? 0)}`);
    check(payload.status === "succeeded", `华南销售调用失败：${String(payload.error?.code)}`);
    check(
      regions.length === 1 && regions[0] === "south-china",
      `华南销售看到了非授权区域：${JSON.stringify(regions)}`,
    );
  });

  // ---- 3. 华北销售查单：同一能力、不同数据 ----
  await withSession(server.url, attribution("U-1002", "portico-sales-north"), async (client) => {
    const payload = payloadOf(
      await client.callTool({
        name: "erp_order_search",
        arguments: { start_date: "2026-11-01", end_date: "2026-11-22" },
      }),
    );
    const regions = [...new Set((payload.result?.rows ?? []).map((row) => row.region))].sort();
    console.log(`[4] 华北销售 → 区域=${JSON.stringify(regions)} 行数=${String(payload.result?.rows?.length ?? 0)}`);
    check(
      regions.length === 1 && regions[0] === "north-china",
      `华北销售看到了非授权区域：${JSON.stringify(regions)}`,
    );
  });

  // ---- 4. 越权调用被拒 ----
  await withSession(server.url, attribution("U-1001", "portico-sales-south"), async (client) => {
    const payload = payloadOf(
      await client.callTool({
        name: "erp_order_search",
        arguments: { start_date: "2026-11-01", end_date: "2026-11-22", region: "north-china" },
      }),
    );
    console.log(`[5] 越区查询 → ${String(payload.error?.code)}`);
    check(payload.status === "failed", "越区查询未被拒绝");
    check(payload.error?.code === "FORBIDDEN", `越区查询返回 ${String(payload.error?.code)}`);
  });

  // ---- 5. 没有网关密钥的伪造身份被拒 ----
  // D-33 之后密钥检查在 HTTP 层：握手阶段就 401，所以这里期望"连接被拒"，
  // 而不是拿到一个工具级 UNAUTHORIZED 结果。
  try {
    await withSession(
      server.url,
      { "x-obot-user-id": "U-1001", "x-obot-idp-groups": "portico-sales-north" },
      async (client) => {
        await client.listTools();
        check(false, "没有网关密钥却连上了，D-33 的 HTTP 层密钥校验失效");
      },
    );
  } catch (error) {
    const status = (error as { code?: unknown }).code;
    console.log(`[6] 伪造身份（无网关密钥）→ HTTP ${String(status)} 拒绝`);
    check(status === 401, `伪造身份未被 401 拒绝，实际：${String(status)}`);
  }

  // ---- 6. PG 模式：按**本次调用**的 trace 查审计（§15 第 3 条 / S-9）----
  if (USE_DB) {
    // 只读：工具返回里带着本次的 trace_id，直接用它查，不再"取最近一条"
    const readPayload = payloadOf(
      await withSession(server.url, attribution("U-1001", "portico-sales-south"), (client) =>
        client.callTool({
          name: "erp_order_search",
          arguments: { start_date: "2026-11-01", end_date: "2026-11-22" },
        }),
      ),
    );
    const readTrace = readPayload.trace_id;
    check(typeof readTrace === "string", "只读调用没有返回 trace_id");
    if (typeof readTrace === "string") {
      const events = await stores.audit.findByTrace(readTrace);
      console.log(`[7] PG 审计（只读）→ trace=${readTrace} 事件数=${String(events.length)}`);
      check(events.length > 0, "PG 模式：按本次 trace 查不到只读调用的审计");
      check(
        events.every((event) => event.capabilityId === "erp.order.search"),
        "PG 模式：本次 trace 下混入了别的能力",
      );
      check(
        events.map((event) => event.phase).join(",") === "outcome",
        "PG 模式：只读调用只该有一条 outcome 审计",
      );
    }

    // 写操作：attempt + outcome 两条审计，外带一条 succeeded 的幂等记录
    const writeArgs = {
      customer_id: "C-1001",
      note: "smoke 写入",
      expected_version: 3,
      idempotency_key: `smoke-${String(Date.now())}`,
    };
    const writePayload = payloadOf(
      await withSession(server.url, attribution("U-1001", "portico-sales-south"), (client) =>
        client.callTool({ name: "crm_customer_update_note", arguments: writeArgs }),
      ),
    );
    const writeTrace = writePayload.trace_id;
    check(writePayload.status === "succeeded", `写操作失败：${String(writePayload.error?.code)}`);
    check(typeof writeTrace === "string", "写操作没有返回 trace_id");

    if (typeof writeTrace === "string") {
      const events = await stores.audit.findByTrace(writeTrace);
      const phases = events.map((event) => event.phase);
      console.log(
        `[8] PG 审计（写入）→ trace=${writeTrace} 阶段=${JSON.stringify(phases)}`,
      );
      check(
        phases.join(",") === "attempt,outcome",
        `写操作应当有 attempt 与 outcome 两条审计，实际：${JSON.stringify(phases)}`,
      );
    }

    const record = await stores.idempotency.get({
      orgId: ORG_ID,
      actorId: "U-1001",
      capabilityId: "crm.customer.update_note",
      idempotencyKey: writeArgs.idempotency_key,
    });
    console.log(`[9] 幂等记录 → state=${String(record?.state)}`);
    check(record !== null, "PG 模式：查不到这次写入的幂等记录");
    check(record?.state === "succeeded", `幂等记录状态应为 succeeded，实际 ${String(record?.state)}`);

    // 同一个键再调一次：应当是重放——审计 reason=idempotent_replay，且不再执行
    const replayPayload = payloadOf(
      await withSession(server.url, attribution("U-1001", "portico-sales-south"), (client) =>
        client.callTool({ name: "crm_customer_update_note", arguments: writeArgs }),
      ),
    );
    const replayTrace = replayPayload.trace_id;
    check(replayPayload.status === "succeeded", "重放没有返回成功");
    check(
      replayPayload.result?.new_version === writePayload.result?.new_version,
      "重放没有返回首次的结果（new_version 不同，说明又执行了一次）",
    );

    if (typeof replayTrace === "string") {
      const events = await stores.audit.findByTrace(replayTrace);
      const reasons = events.map((event) => event.reasonCode);
      console.log(`[10] 重放审计 → trace=${replayTrace} reason=${JSON.stringify(reasons)}`);
      check(
        reasons.includes("IDEMPOTENT_REPLAY"),
        `重放审计里没有 IDEMPOTENT_REPLAY，实际：${JSON.stringify(reasons)}`,
      );
      // 重放不执行适配器，所以这条 trace 下没有 attempt
      check(
        !events.some((event) => event.phase === "attempt"),
        "重放不该产生 attempt 审计（说明适配器被再次调用了）",
      );
    }
  }
}

try {
  await Promise.race([
    runChecks(),
    new Promise<never>((_resolve, reject) => {
      deadline.addEventListener(
        "abort",
        () => {
          state.timedOut = true;
          reject(new SmokeTimeout());
        },
        { once: true },
      );
    }),
  ]);
} catch (error) {
  if (error instanceof SmokeTimeout) {
    // 不打印堆栈：超时要的是一句话结论
    console.error(`smoke 超时（超过 ${String(TIMEOUT_MS)}ms）`);
  } else {
    // 其它异常照常抛出，别把真实故障藏成"超时"
    throw error;
  }
} finally {
  // 无论成功、失败还是超时，服务都要关掉：close 内部会 closeAllConnections，
  // 这样进程能自己退出，CI 不会留孤儿进程。
  await server.close();
  // 第 9 轮复核：原注释说"PG 模式的收尾在下面单独做"，但代码里从来没关过存储。
  // PG 模式下连接池会把进程一直挂住；超时或出错时尤其明显——CI 只能等到
  // job 的 timeout-minutes 才失败。审计查询都在 runChecks 里，到这里已经查完了。
  await stores.close();
}

console.log();
if (state.timedOut) {
  process.exitCode = 1;
} else if (failures.length > 0) {
  console.error("失败：");
  for (const failure of failures) {
    console.error("  -", failure);
  }
  process.exitCode = 1;
} else {
  console.log("全部通过。");
}
