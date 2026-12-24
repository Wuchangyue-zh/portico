/**
 * MCP 服务入口：`pnpm mcp:serve`（读取 .env）。
 *
 * 配置全部来自环境变量（PORTICO_GATEWAY_SECRET / PORTICO_ORG_ID / PORTICO_HOST /
 * PORTICO_PORT，以及持久化相关的 PORTICO_DATABASE_URL / PORTICO_ENV /
 * PORTICO_DB_POOL_MAX / PORTICO_DB_SCHEMA，策略来源 PORTICO_POLICY_SOURCE）。
 *
 * 启动前先决定审计与幂等落在哪里（持久化设计 §3 / §12 第 7 条）：
 *   - 没有数据库连接串 → 内存实现 + 明确告警；
 *   - 有 → 连上后检查迁移是否最新、账号是不是超级用户；
 *   - 任何一项不通过（生产环境缺连接串、迁移没跑、生产环境用超级用户）→ 退出码 1。
 *
 * 策略来源（Console 设计 §4）：
 *   - code（默认）：组策略来自代码，组成员关系来自调用方；
 *   - db：员工、组、停用名单都从库里读，每 10 秒检查一次是否有变更。
 *     需要数据库；**冷启动读不到策略就不启动**。
 *
 * 客服平台（首个真实模块，@portico/adapter-kf）：设置了 PORTICO_KF_BASE_URL 就接入 kf.hospital.search，
 * 同时必须有 PORTICO_DELEGATION_SIGNING_KEY；配置不全以退出码 1 结束。没设置就只有两个示例能力。
 */
import { PorticoError, RefreshingPolicySource, main, policySourceModeFromEnv, readConfigFromEnv } from "@portico/runtime";
import type { PolicySourceMode } from "@portico/runtime";
import { createDemoApp } from "@portico/mock-legacy";
import { kfExtraFromEnv } from "@portico/adapter-kf";
import type { KfExtra } from "@portico/adapter-kf";
import { hostname } from "node:os";

import { PostgresPolicyLoader, consumerInstanceId, openStoresFromEnv, redactConnectionError } from "@portico/store-postgres";

const log = (message: string): void => {
  console.error(message);
};

// 第 9 轮复核：先校验不需要连库的配置（密钥、地址、端口、策略来源）。
// 配置本身有误时根本不该去碰数据库——既省掉一次连接，也避免数据库不可达时
// 先卡在建连超时上，把真正的原因（比如缺密钥）藏到 5 秒之后。
let configOk = true;
let policyMode: PolicySourceMode = "code";
let kfExtra: KfExtra | null = null;
try {
  readConfigFromEnv(process.env);
  policyMode = policySourceModeFromEnv(process.env);
  if (policyMode === "db" && (process.env["PORTICO_DATABASE_URL"] ?? "") === "") {
    throw new Error("PORTICO_POLICY_SOURCE=db 需要数据库：请设置 PORTICO_DATABASE_URL");
  }
  kfExtra = await kfExtraFromEnv(process.env);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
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
    stores = undefined;
  }
}

let policy: RefreshingPolicySource | undefined;
if (stores !== undefined && policyMode === "db") {
  const pool = stores.pool;
  try {
    if (pool === null) {
      throw new Error("PORTICO_POLICY_SOURCE=db 需要 Postgres 存储");
    }
    const orgId = readConfigFromEnv(process.env).orgId;
    const loader = new PostgresPolicyLoader(pool, orgId);
    const instance = consumerInstanceId(hostname(), process.pid);
    // 心跳让 Console 看得到 Runtime 确实在 db 模式、加载到了哪个版本（R10-09）
    policy = await RefreshingPolicySource.start(loader, {
      log,
      heartbeat: (revision) => loader.heartbeat("runtime", instance, revision),
    });
    if (policy.current().subjects.size === 0) {
      log(`[配置] 策略来源是 db，但组织 ${orgId} 里还没有任何员工：所有调用都会被拒绝。先运行 pnpm console:import。`);
    }
  } catch (error) {
    console.error(
      error instanceof PorticoError
        ? error.message
        : `加载策略失败：${redactConnectionError(error, process.env["PORTICO_DATABASE_URL"]).message}`,
    );
    process.exitCode = 1;
    await stores.close();
    stores = undefined;
  }
}

if (stores !== undefined) {
  // 闭包里 let 的收窄会失效，先固定成 const
  const opened = stores;
  const loaded = policy;
  const extra = kfExtra;
  log(`[配置] 审计与幂等落点：${opened.mode === "postgres" ? "PostgreSQL" : "内存（不持久化）"}`);
  log(extra === null ? "[配置] 客服平台：未接入（没有设置 PORTICO_KF_BASE_URL）" : `[配置] 客服平台：已接入 ${extra.endpoint}`);
  log(`[配置] 策略来源：${loaded === undefined ? "代码（code）" : `数据库（db，版本 ${String(loaded.current().revision)}）`}`);
  const exitCode = await main({
    buildApp: (config) =>
      createDemoApp({
        ...config,
        stores: opened,
        ...(loaded === undefined ? {} : { policy: loaded }),
        ...(extra === null ? {} : { extra }),
      }),
    closeExtra: async () => {
      loaded?.close();
      await opened.close();
    },
  });
  process.exitCode = exitCode;
}
