/**
 * Console 服务入口：`pnpm console:serve`（读取 .env）。
 *
 * 启动前做和 Runtime 一样的数据库检查（迁移是否最新、生产环境是否误用超级用户），
 * 不通过就以退出码 1 结束。默认只监听 127.0.0.1:8200。
 */
import { once } from "node:events";

import { kfEnabled, loadKfContracts } from "@portico/adapter-kf";
import { buildDemoRegistry } from "@portico/mock-legacy";
import { StorePool, preflight, redactConnectionError } from "@portico/store-postgres";

import { ConsoleConfigError, parseConsoleConfig } from "./config.ts";
import type { ConsoleConfig } from "./config.ts";
import { createConsoleServer } from "./server.ts";
import { ConsoleStore } from "./store.ts";

const log = (line: string): void => {
  console.error(line);
};

async function run(): Promise<number> {
  let config: ConsoleConfig;
  try {
    config = parseConsoleConfig(process.env);
  } catch (error) {
    console.error(error instanceof ConsoleConfigError ? error.message : "配置错误");
    return 1;
  }

  const pool = new StorePool({
    connectionString: config.databaseUrl,
    ...(config.schema === undefined ? {} : { schema: config.schema }),
    max: 4,
    applicationName: "portico-console",
  });

  try {
    const checked = await preflight(pool, { schema: pool.schema, env: process.env });
    for (const warning of checked.warnings) {
      log(`[配置] ${warning}`);
    }
  } catch (error) {
    console.error(redactConnectionError(error, config.databaseUrl).message);
    await pool.close();
    return 1;
  }

  // 能力目录与 Runtime 用同一份：mock-legacy 的两个示例契约，加上 Runtime 同样按
  // PORTICO_KF_BASE_URL 决定是否接入的客服平台契约（Console 只要契约，不需要委托私钥）。
  // 真实部署把这里换成加载自己契约目录的函数。
  const server = createConsoleServer({
    store: new ConsoleStore(pool),
    publicUrl: config.publicUrl,
    registry: buildDemoRegistry(kfEnabled(process.env) ? loadKfContracts() : []),
    log,
  });
  server.listen(config.port, config.host);
  await once(server, "listening");
  log(
    JSON.stringify({
      event: "console.listening",
      host: config.host,
      port: config.port,
      public_url: config.publicUrl,
      login_link: config.loginLinkEnabled,
    }),
  );

  await new Promise<void>((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
  await pool.close();
  return 0;
}

process.exitCode = await run();
