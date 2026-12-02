/**
 * Console 的命令行（只在服务器上执行，设计 §3 / §6 / §9）：
 *
 *   角色
 *     pnpm console:grant <工号> <admin|auditor|operator>
 *     pnpm console:revoke <工号> <角色>          撤销后此人的所有 Console 会话立即失效
 *     pnpm console:roles <工号>
 *     pnpm console:login-link <工号>             打印 5 分钟有效、只能用一次的登录链接
 *
 *   策略（PORTICO_POLICY_SOURCE=db 时生效）
 *     pnpm console:import <文件.json> [--apply]  首次导入员工、组、权限；不加 --apply 只预览
 *     pnpm console:export                        打印库里的当前策略（与导入文件同格式）
 *     pnpm console:subject <工号> disable|enable  停用 / 恢复员工（10 秒内生效）
 *     pnpm console:capability <能力ID> disable <原因> | enable
 *     pnpm console:account <工号> wecom|dingtalk <userid|->   绑定或解绑平台账号（页面上不能改，见 R10-08）
 *
 * 角色只能从这里授予：Console 页面上没有授权入口，被盗的会话没法给自己升级。
 * 所有变更都写进 admin_events，执行人记为 "cli"。
 */
import { readFileSync } from "node:fs";

import { StorePool, redactConnectionError } from "@portico/store-postgres";

import { ConsoleConfigError, checkSubjectId, parseConsoleConfig } from "./config.ts";
import type { ConsoleConfig } from "./config.ts";
import {
  PolicyAdminError,
  readPolicy,
  replacePolicy,
  disableCapability,
  enableCapability,
  exportPolicyWith,
  importPolicy,
  setSubjectStatus,
  summarize,
} from "./policy-admin.ts";
import { PolicyFileError, parsePolicyFile, policyFileToJson } from "./policy-file.ts";
import { CONSOLE_ROLES, ConsoleStore, isConsoleRole } from "./store.ts";

const USAGE = `用法：
  pnpm console:grant <工号> <${CONSOLE_ROLES.join("|")}>
  pnpm console:revoke <工号> <角色>
  pnpm console:roles <工号>
  pnpm console:login-link <工号>
  pnpm console:import <文件.json> [--apply]
  pnpm console:export
  pnpm console:subject <工号> disable|enable
  pnpm console:capability <能力ID> disable <原因>
  pnpm console:capability <能力ID> enable
  pnpm console:account <工号> wecom|dingtalk <userid>    （userid 写 - 表示解绑）`;

class UsageError extends Error {}

async function roleCommand(
  store: ConsoleStore,
  config: ConsoleConfig,
  command: string,
  args: readonly string[],
): Promise<number> {
  const subjectId = checkSubjectId(args[0]);
  switch (command) {
    case "grant":
    case "revoke": {
      const role = args[1];
      if (!isConsoleRole(role)) {
        console.error(`角色只能是 ${CONSOLE_ROLES.join(" / ")}`);
        return 1;
      }
      const changed =
        command === "grant"
          ? await store.grantRole(config.orgId, subjectId, role, "cli", new Date())
          : await store.revokeRole(config.orgId, subjectId, role, "cli", new Date());
      console.log(
        changed
          ? `${command === "grant" ? "已授予" : "已撤销"}：${subjectId} ${role}（组织 ${config.orgId}）`
          : `无变化：${subjectId} ${command === "grant" ? "已经有" : "本来就没有"} ${role}`,
      );
      return 0;
    }
    case "roles": {
      const roles = await store.rolesOf(config.orgId, subjectId);
      console.log(roles.length === 0 ? `${subjectId} 没有 Console 角色` : `${subjectId}：${roles.join("、")}`);
      return 0;
    }
    default: {
      // login-link
      if (!config.loginLinkEnabled) {
        console.error("生产环境默认关闭一次性登录链接。确需使用请设置 PORTICO_CONSOLE_ALLOW_LOGIN_LINK=1（用完建议关掉）。");
        return 1;
      }
      const roles = await store.rolesOf(config.orgId, subjectId);
      if (roles.length === 0) {
        console.error(`${subjectId} 没有任何 Console 角色，先用 pnpm console:grant 授予。`);
        return 1;
      }
      const token = await store.createLoginToken(config.orgId, subjectId, "cli", new Date());
      console.log("登录链接（5 分钟内有效，只能用一次；不要转发）：");
      console.log(`${config.publicUrl}/login?token=${token}`);
      return 0;
    }
  }
}

async function policyCommand(
  pool: StorePool,
  config: ConsoleConfig,
  command: string,
  args: readonly string[],
): Promise<number> {
  switch (command) {
    case "import": {
      const file = args.find((arg) => !arg.startsWith("--"));
      if (file === undefined) {
        throw new UsageError();
      }
      let raw: unknown;
      try {
        raw = JSON.parse(readFileSync(file, "utf8"));
      } catch {
        console.error("读不了这个文件，或者它不是合法的 JSON");
        return 1;
      }
      const policy = parsePolicyFile(raw);
      const summary = summarize(policy);
      console.log(`组织 ${config.orgId}，将导入：`);
      console.log(
        `  组 ${String(summary.groups)} 个、员工 ${String(summary.employees)} 人、平台账号 ${String(summary.accounts)} 个、` +
          `组成员关系 ${String(summary.memberships)} 条、停用能力 ${String(summary.disabledCapabilities)} 个`,
      );
      for (const [name, group] of policy.groups) {
        const scope = Object.entries(group.scope)
          .map(([dimension, values]) => `${dimension}=${values.join("|")}`)
          .join("；");
        console.log(`  - ${name}：权限 ${group.permissions.join(", ") || "（无）"}；范围 ${scope || "（无）"}`);
      }
      if (!args.includes("--apply")) {
        console.log("这是预览，没有写入。确认无误后加 --apply 再执行一次。");
        return 0;
      }
      const result = await importPolicy(pool, config.orgId, policy, "cli", new Date());
      console.log(`已导入，策略版本 ${String(result.revision)}。Runtime 与机器人会在 10 秒内生效（需 PORTICO_POLICY_SOURCE=db）。`);
      return 0;
    }
    case "export": {
      const policy = await pool.transaction(async (client) => {
        await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
        return exportPolicyWith(client, config.orgId);
      });
      console.log(JSON.stringify(policyFileToJson(policy), null, 2));
      return 0;
    }
    case "subject": {
      const subjectId = checkSubjectId(args[0]);
      const action = args[1];
      if (action !== "disable" && action !== "enable") {
        throw new UsageError();
      }
      const result = await setSubjectStatus(
        pool,
        config.orgId,
        subjectId,
        action === "disable" ? "disabled" : "active",
        "cli",
        new Date(),
      );
      console.log(
        result === null
          ? `无变化：${subjectId} 不存在，或者已经是${action === "disable" ? "停用" : "启用"}状态`
          : `已${action === "disable" ? "停用" : "恢复"} ${subjectId}，策略版本 ${String(result.revision)}，10 秒内生效`,
      );
      return 0;
    }
    case "capability": {
      const capabilityId = args[0] ?? "";
      const action = args[1];
      if (action === "disable") {
        const reason = args.slice(2).join(" ");
        const result = await disableCapability(pool, config.orgId, capabilityId, reason, "cli", new Date());
        console.log(`已停用 ${capabilityId}，策略版本 ${String(result.revision)}，10 秒内生效`);
        return 0;
      }
      if (action === "enable") {
        const result = await enableCapability(pool, config.orgId, capabilityId, "cli", new Date());
        console.log(
          result === null
            ? `无变化：${capabilityId} 本来就没有停用`
            : `已恢复 ${capabilityId}，策略版本 ${String(result.revision)}，10 秒内生效`,
        );
        return 0;
      }
      throw new UsageError();
    }
    case "account": {
      const subjectId = checkSubjectId(args[0]);
      const platform = args[1];
      const userId = args[2] ?? "";
      if ((platform !== "wecom" && platform !== "dingtalk") || userId === "") {
        throw new UsageError();
      }
      const { revision, policy } = await readPolicy(pool, config.orgId);
      const employee = policy.employees.find((item) => item.subjectId === subjectId);
      if (employee === undefined) {
        console.error(`没有员工 ${subjectId}`);
        return 1;
      }
      const accounts: Record<string, string> = {};
      for (const [key, value] of Object.entries(employee.accounts)) {
        if (key !== platform && typeof value === "string") {
          accounts[key] = value;
        }
      }
      if (userId !== "-") {
        accounts[platform] = userId;
      }
      const target = {
        ...policy,
        employees: policy.employees.map((item) => (item.subjectId === subjectId ? { ...item, accounts } : item)),
      };
      const result = await replacePolicy(pool, config.orgId, target, revision, "cli", new Date(), "policy.account_update", {
        subject: subjectId,
        platform,
      });
      console.log(
        result === null
          ? `无变化：${subjectId} 的 ${platform} 账号本来就是这样`
          : `已${userId === "-" ? "解绑" : "绑定"} ${subjectId} 的 ${platform} 账号，策略版本 ${String(result.revision)}，10 秒内生效`,
      );
      return 0;
    }
    default:
      throw new UsageError();
  }
}

const ROLE_COMMANDS = new Set(["grant", "revoke", "roles", "login-link"]);
const POLICY_COMMANDS = new Set(["import", "export", "subject", "capability", "account"]);

async function run(args: readonly string[]): Promise<number> {
  const [command = "", ...rest] = args;
  if (!ROLE_COMMANDS.has(command) && !POLICY_COMMANDS.has(command)) {
    console.error(USAGE);
    return 1;
  }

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
    max: 1,
    applicationName: "portico-console-cli",
  });
  try {
    return ROLE_COMMANDS.has(command)
      ? await roleCommand(new ConsoleStore(pool), config, command, rest)
      : await policyCommand(pool, config, command, rest);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(USAGE);
    } else if (
      error instanceof ConsoleConfigError ||
      error instanceof PolicyFileError ||
      error instanceof PolicyAdminError
    ) {
      console.error(error.message);
    } else {
      console.error(redactConnectionError(error, config.databaseUrl).message);
    }
    return 1;
  } finally {
    await pool.close();
  }
}

process.exitCode = await run(process.argv.slice(2));
