/**
 * `pnpm db:migrate` 的入口。
 *
 * 连接串只从环境变量 `PORTICO_DATABASE_URL` 读，不写死、不拼 schema
 * （设计 §3 / §12 第 8 条）。schema 名默认 `portico`，可用
 * `PORTICO_DB_SCHEMA` 覆盖（测试用临时 schema 时走的是代码里的 API，
 * 不是这个 CLI）。
 *
 * 由根目录的脚本调用：
 *   node --env-file-if-exists=.env packages/store-postgres/src/cli-migrate.ts
 *
 * 退出码：0 成功（含"已是最新"）；1 配置或执行失败。
 */
import { StorePool, latestVersion, migrate, redactConnectionError } from "./index.ts";

async function main(): Promise<number> {
  const connectionString = process.env["PORTICO_DATABASE_URL"] ?? "";
  if (connectionString === "") {
    console.error(
      "未配置 PORTICO_DATABASE_URL。\n" +
        "迁移需要直接连数据库；请在 .env 里设置，或改用内存实现（不执行迁移）。",
    );
    return 1;
  }

  const schema = process.env["PORTICO_DB_SCHEMA"] ?? undefined;
  const max = Number(process.env["PORTICO_DB_POOL_MAX"] ?? "1");
  const pool = new StorePool({
    connectionString,
    ...(schema === undefined ? {} : { schema }),
    max: Number.isInteger(max) && max > 0 ? max : 1,
    applicationName: "portico-migrate",
  });

  try {
    const result = await pool.withClient((client) => migrate(client, schema === undefined ? {} : { schema }));

    console.log(`schema=${result.schema} 目标版本=${String(latestVersion())}`);
    if (result.applied.length === 0) {
      console.log(`已是最新，无需迁移（跳过 ${String(result.skipped.length)} 个已应用版本）`);
    } else {
      console.log(`本次应用：${result.applied.map(String).join(", ")}`);
      console.log(`已跳过（之前应用过且 checksum 一致）：${result.skipped.map(String).join(", ") || "无"}`);
    }
    return 0;
  } catch (error) {
    // 只输出脱敏后的文案：不放连接串，也不放任何 SQL 参数值
    console.error(redactConnectionError(error, connectionString).message);
    return 1;
  } finally {
    await pool.close();
  }
}

process.exitCode = await main();
