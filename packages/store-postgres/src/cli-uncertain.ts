/**
 * `pnpm db:uncertain`：uncertain 幂等记录的人工核对（§16.3）。
 *
 * 直连数据库的运维工具，**不通过 MCP 暴露**：它不是业务能力，是"人去确认上游
 * 到底执行了没有"。用子命令而不是交互式提示，是为了能进脚本与告警。
 *
 *   list   [--org <id>] [--older-than <天>]
 *   check  [--older-than <天>]     存在超过阈值时以退出码 2 结束
 *   resolve <org> <actor> <capability> <key> --as executed|not-executed --by <人> --note <说明>
 *
 * 退出码：0 正常；1 配置或执行错误；2 check 发现超阈值记录。
 */
import {
  PostgresReconcileStore,
  StorePool,
  redactConnectionError,
} from "./index.ts";
import os from "node:os";

import { reconcileList, reconcileResolve } from "@portico/runtime";


function usage(): string {
  return [
    "用法：pnpm db:uncertain <子命令>",
    "",
    "  list   [--org <id>] [--older-than <天>]",
    "  check  [--older-than <天>]        存在超阈值记录时以退出码 2 退出",
    "  resolve <org> <actor> <capability> <key> \\",
    "          --as executed|not-executed --by <操作人> --note <说明>",
  ].join("\n");
}

/** 取 `--name value` 形式的选项。 */
function option(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  if (index < 0) {
    return undefined;
  }
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`选项 --${name} 缺少取值`);
  }
  return value;
}

function requiredOption(args: readonly string[], name: string): string {
  const value = option(args, name);
  if (value === undefined || value === "") {
    throw new Error(`缺少必填选项 --${name}`);
  }
  return value;
}

function positionals(args: readonly string[]): string[] {
  const result: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg.startsWith("--")) {
      index += 1; // 跳过取值
      continue;
    }
    result.push(arg);
  }
  return result;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const subcommand = argv[0];
  const rest = argv.slice(1);

  if (subcommand === undefined) {
    console.error(usage());
    return 1;
  }

  const connectionString = process.env["PORTICO_DATABASE_URL"] ?? "";
  if (connectionString === "") {
    console.error("未配置 PORTICO_DATABASE_URL。人工核对必须直连数据库。");
    return 1;
  }

  const schema = process.env["PORTICO_DB_SCHEMA"];
  const pool = new StorePool({
    connectionString,
    ...(schema === undefined ? {} : { schema }),
    max: 1,
    applicationName: "portico-uncertain",
  });

  try {
    if (subcommand === "list") {
      const orgId = option(rest, "org");
      const olderThanRaw = option(rest, "older-than");
      const rows = await reconcileList(new PostgresReconcileStore(pool), {
        ...(orgId === undefined ? {} : { orgId }),
        ...(olderThanRaw === undefined ? {} : { olderThanDays: Number(olderThanRaw) }),
      });

      if (rows.length === 0) {
        console.log("没有需要人工核对的记录。");
        return 0;
      }
      // 只打印标识与时间：参数与响应内容一概不显示
      console.log("org | actor | capability | key | trace | created_at | digest");
      for (const row of rows) {
        console.log(
          [
            row.orgId,
            row.actorId,
            row.capabilityId,
            row.idempotencyKey,
            row.traceId,
            row.createdAt,
            row.requestDigest.slice(0, 12),
          ].join(" | "),
        );
      }
      console.log(`共 ${String(rows.length)} 条。`);
      return 0;
    }

    if (subcommand === "check") {
      const olderThanRaw = option(rest, "older-than");
      const olderThanDays = olderThanRaw === undefined ? 7 : Number(olderThanRaw);
      const rows = await reconcileList(new PostgresReconcileStore(pool), { olderThanDays });

      if (rows.length > 0) {
        console.error(
          `有 ${String(rows.length)} 条超过 ${String(olderThanDays)} 天的记录待人工核对（退出码 2）。`,
        );
        return 2;
      }
      console.log(`没有超过 ${String(olderThanDays)} 天的记录。`);
      return 0;
    }

    if (subcommand === "resolve") {
      const [orgId, actorId, capabilityId, idempotencyKey] = positionals(rest);
      if (
        orgId === undefined ||
        actorId === undefined ||
        capabilityId === undefined ||
        idempotencyKey === undefined
      ) {
        console.error("resolve 需要四个位置参数：<org> <actor> <capability> <key>");
        console.error(usage());
        return 1;
      }

      const verdict = requiredOption(rest, "as");
      if (verdict !== "executed" && verdict !== "not-executed") {
        throw new Error("--as 只能是 executed 或 not-executed");
      }
      const by = requiredOption(rest, "by");
      const note = requiredOption(rest, "note");

      const result = await reconcileResolve({
        store: new PostgresReconcileStore(pool),
        scope: { orgId, actorId, capabilityId, idempotencyKey },
        as: verdict,
        by,
        note,
        // M-7①：记录实际执行 CLI 的操作系统用户
        osUser: os.userInfo().username,
      });

      if (!result.applied) {
        console.error("该记录不处于 uncertain 状态，未做任何改动。");
        return 1;
      }
      console.log(
        `已核对：${verdict}（幂等键 ${idempotencyKey}，操作人 ${by}）。审计已写入。`,
      );
      return 0;
    }

    console.error(`未知子命令：${subcommand}`);
    console.error(usage());
    return 1;
  } catch (error) {
    console.error(redactConnectionError(error, connectionString).message);
    return 1;
  } finally {
    await pool.close();
  }
}

process.exitCode = await main();
