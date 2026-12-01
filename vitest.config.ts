import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";

import { defineConfig } from "vitest/config";

/**
 * 本地 `pnpm test` 也要真的跑 Postgres 测试：以前 `pnpm test` 不读 .env，
 * 持久化测试在本机会静默跳过（只有手动导入 .env 才会跑）。
 *
 * 这里**只**从 .env 取 `PORTICO_TEST_DATABASE_URL` 一项：.env 里还有大模型、企业微信
 * 的凭据，测试进程用不着，也不该拿到。已在环境里设置的值优先（包括 CI）。
 * 想在本机临时跳过数据库测试：`$env:PORTICO_TEST_DATABASE_URL=""`（设为空串）。
 */
const TEST_DSN = "PORTICO_TEST_DATABASE_URL";
if (process.env[TEST_DSN] === undefined && existsSync(".env")) {
  const value = parseEnv(readFileSync(".env", "utf8"))[TEST_DSN];
  if (value !== undefined && value !== "") {
    process.env[TEST_DSN] = value;
  }
}

// 各包自带 vitest.config.ts（test.name 用于区分输出），
// 根配置只负责把它们聚合成一次运行：pnpm test === vitest run。
export default defineConfig({
  test: {
    projects: ["packages/*", "examples/*"],
  },
});
