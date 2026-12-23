/**
 * 看最近的审计记录：`pnpm audit:tail [条数]`（读取 .env，默认 20 条，最多 200）。
 *
 * 只打印审计字段（时间、员工、能力、阶段、决定、结果、原因码、trace），没有业务数据。
 * 验收时用它核对"每次调用都留了痕"；日常查询用 Console 的审计页。
 */
import { StorePool, redactConnectionError } from "@portico/store-postgres";

const LIMIT_MAX = 200;

function shanghai(date: Date): string {
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(date);
}

async function run(): Promise<number> {
  const dsn = process.env["PORTICO_DATABASE_URL"] ?? "";
  if (dsn === "") {
    console.error("缺少环境变量 PORTICO_DATABASE_URL");
    return 1;
  }
  const requested = Number(process.argv[2] ?? "20");
  const limit = Number.isInteger(requested) && requested > 0 ? Math.min(requested, LIMIT_MAX) : 20;
  const schema = process.env["PORTICO_DB_SCHEMA"]?.trim() ?? "";
  const orgText = process.env["PORTICO_ORG_ID"]?.trim() ?? "";
  const orgId = orgText === "" ? "org-demo" : orgText;
  const pool = new StorePool({
    connectionString: dsn,
    ...(schema === "" ? {} : { schema }),
    max: 1,
    applicationName: "portico-audit-tail",
  });
  try {
    const result = await pool.query<{
      occurred_at: Date;
      actor_id: string;
      capability_id: string;
      phase: string;
      decision: string;
      result_status: string;
      reason_code: string | null;
      trace_id: string;
    }>(
      `SELECT occurred_at, actor_id, capability_id, phase, decision, result_status, reason_code, trace_id
         FROM audit_events WHERE org_id = $1 ORDER BY occurred_at DESC, event_id DESC LIMIT $2`,
      [orgId, limit],
    );
    console.log(`最近 ${String(result.rows.length)} 条审计（组织 ${orgId}，旧的在前）：`);
    for (const row of [...result.rows].reverse()) {
      console.log(
        [
          shanghai(row.occurred_at),
          row.actor_id,
          row.capability_id,
          row.phase,
          row.decision,
          row.result_status,
          row.reason_code ?? "-",
          row.trace_id,
        ].join("  "),
      );
    }
    return 0;
  } catch (error) {
    console.error(redactConnectionError(error, dsn).message);
    return 1;
  } finally {
    await pool.close();
  }
}

process.exitCode = await run();
