/**
 * `pnpm db:purge`：按保留期清理过期审计与幂等记录。
 *
 * 只读配置、调一次 `purge_expired(N)`、打印删除条数。**不带定时器**：
 * 由部署方用 cron / systemd timer 调度（§16.1），这样"何时删审计"是显式的。
 *
 * 退出码：0 成功（含"没有可删的"）；1 配置或执行失败。
 */
import { StorePool, readAuditRetentionDays, redactConnectionError } from "./index.ts";

interface PurgeResult {
  readonly audit_deleted: string | number;
  readonly idempotency_deleted: string | number;
}

async function main(): Promise<number> {
  const connectionString = process.env["PORTICO_DATABASE_URL"] ?? "";
  if (connectionString === "") {
    console.error("未配置 PORTICO_DATABASE_URL。清理必须直连数据库。");
    return 1;
  }

  let retentionDays: number;
  try {
    retentionDays = readAuditRetentionDays(process.env);
  } catch (error) {
    console.error(redactConnectionError(error, connectionString).message);
    return 1;
  }

  const schema = process.env["PORTICO_DB_SCHEMA"];
  const pool = new StorePool({
    connectionString,
    ...(schema === undefined ? {} : { schema }),
    max: 1,
    applicationName: "portico-purge",
  });

  try {
    const result = await pool.query<PurgeResult>("SELECT * FROM purge_expired($1)", [retentionDays]);
    const row = result.rows[0];
    const auditDeleted = Number(row?.audit_deleted ?? 0);
    const idempotencyDeleted = Number(row?.idempotency_deleted ?? 0);

    // 只打印条数与配置，不打印任何业务数据
    console.log(
      `已清理：审计 ${String(auditDeleted)} 条，幂等记录 ${String(idempotencyDeleted)} 条` +
        `（组织默认保留 ${String(retentionDays)} 天，schema=${pool.schema}）`,
    );
    return 0;
  } catch (error) {
    console.error(redactConnectionError(error, connectionString).message);
    return 1;
  } finally {
    await pool.close();
  }
}

process.exitCode = await main();
