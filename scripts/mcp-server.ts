/**
 * MCP 服务入口：`pnpm mcp:serve`。
 *
 * 配置全部来自环境变量（PORTICO_GATEWAY_SECRET / PORTICO_ORG_ID / PORTICO_HOST /
 * PORTICO_PORT，以及持久化相关的 PORTICO_DATABASE_URL / PORTICO_ENV /
 * PORTICO_DB_POOL_MAX / PORTICO_DB_SCHEMA）。
 *
 * 启动前先决定审计与幂等落在哪里（持久化设计 §3 / §12 第 7 条）：
 *   - 没有数据库连接串 → 内存实现 + 明确告警；
 *   - 有 → 连上后检查迁移是否最新、账号是不是超级用户；
 *   - 任何一项不通过（生产环境缺连接串、迁移没跑、生产环境用超级用户）→ 退出码 1。
 */
import { PorticoError, main, readConfigFromEnv } from "@portico/runtime";
import { createDemoApp } from "@portico/mock-legacy";
import { openStoresFromEnv, redactConnectionError } from "@portico/store-postgres";

const log = (message: string): void => {
  console.error(message);
};

// 第 9 轮复核：先校验不需要连库的配置（密钥、地址、端口）。
// 配置本身有误时根本不该去碰数据库——既省掉一次连接，也避免数据库不可达时
// 先卡在建连超时上，把真正的原因（比如缺密钥）藏到 5 秒之后。
let configOk = true;
try {
  readConfigFromEnv(process.env);
} catch (error) {
  console.error(error instanceof PorticoError ? error.message : String(error));
  process.exitCode = 1;
  configOk = false;
}

let stores: Awaited<ReturnType<typeof openStoresFromEnv>> | undefined;
if (configOk) {
  try {
    stores = await openStoresFromEnv(process.env, { logger: log });
  } catch (error) {
    console.error(redactConnectionError(error, process.env["PORTICO_DATABASE_URL"]).message);
    process.exitCode = 1;
    // 顶层 await 里不能 return，用一个显式的早退块
    stores = undefined;
  }
}

if (stores !== undefined) {
  // 闭包里 let 的收窄会失效，先固定成 const
  const opened = stores;
  log(`[配置] 审计与幂等落点：${opened.mode === "postgres" ? "PostgreSQL" : "内存（不持久化）"}`);
  const exitCode = await main({
    buildApp: (config) => createDemoApp({ ...config, stores: opened }),
    closeExtra: () => opened.close(),
  });
  process.exitCode = exitCode;
}
