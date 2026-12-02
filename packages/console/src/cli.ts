/**
 * Console 的命令行（只在服务器上执行，设计 §3 / §6）：
 *
 *   pnpm console:grant <工号> <admin|auditor|operator>
 *   pnpm console:revoke <工号> <角色>          撤销后此人的所有 Console 会话立即失效
 *   pnpm console:roles <工号>
 *   pnpm console:login-link <工号>             打印 5 分钟有效、只能用一次的登录链接
 *
 * 角色只能从这里授予：Console 页面上没有授权入口，被盗的会话没法给自己升级。
 * 所有变更都写进 admin_events，执行人记为 "cli"。
 */
import { StorePool, redactConnectionError } from "@portico/store-postgres";

import { ConsoleConfigError, checkSubjectId, parseConsoleConfig } from "./config.ts";
import type { ConsoleConfig } from "./config.ts";
import { CONSOLE_ROLES, ConsoleStore, isConsoleRole } from "./store.ts";

const USAGE = `用法：
  pnpm console:grant <工号> <${CONSOLE_ROLES.join("|")}>
  pnpm console:revoke <工号> <角色>
  pnpm console:roles <工号>
  pnpm console:login-link <工号>`;

async function run(args: readonly string[]): Promise<number> {
  const [command, subjectArg, roleArg] = args;
  let config: ConsoleConfig;
  let subjectId: string;
  try {
    config = parseConsoleConfig(process.env);
    subjectId = checkSubjectId(subjectArg);
  } catch (error) {
    console.error(error instanceof ConsoleConfigError ? error.message : "配置错误");
    console.error(USAGE);
    return 1;
  }

  const pool = new StorePool({
    connectionString: config.databaseUrl,
    ...(config.schema === undefined ? {} : { schema: config.schema }),
    max: 1,
    applicationName: "portico-console-cli",
  });
  const store = new ConsoleStore(pool);
  try {
    switch (command) {
      case "grant":
      case "revoke": {
        if (!isConsoleRole(roleArg)) {
          console.error(`角色只能是 ${CONSOLE_ROLES.join(" / ")}`);
          return 1;
        }
        const changed =
          command === "grant"
            ? await store.grantRole(config.orgId, subjectId, roleArg, "cli", new Date())
            : await store.revokeRole(config.orgId, subjectId, roleArg, "cli", new Date());
        console.log(
          changed
            ? `${command === "grant" ? "已授予" : "已撤销"}：${subjectId} ${roleArg}（组织 ${config.orgId}）`
            : `无变化：${subjectId} ${command === "grant" ? "已经有" : "本来就没有"} ${roleArg}`,
        );
        return 0;
      }
      case "roles": {
        const roles = await store.rolesOf(config.orgId, subjectId);
        console.log(roles.length === 0 ? `${subjectId} 没有 Console 角色` : `${subjectId}：${roles.join("、")}`);
        return 0;
      }
      case "login-link": {
        if (!config.loginLinkEnabled) {
          console.error(
            "生产环境默认关闭一次性登录链接。确需使用请设置 PORTICO_CONSOLE_ALLOW_LOGIN_LINK=1（用完建议关掉）。",
          );
          return 1;
        }
        const roles = await store.rolesOf(config.orgId, subjectId);
        if (roles.length === 0) {
          console.error(`${subjectId} 没有任何 Console 角色，先用 pnpm console:grant 授予。`);
          return 1;
        }
        const token = await store.createLoginToken(config.orgId, subjectId, "cli", new Date());
        console.log(`登录链接（5 分钟内有效，只能用一次；不要转发）：`);
        console.log(`${config.publicUrl}/login?token=${token}`);
        return 0;
      }
      default:
        console.error(USAGE);
        return 1;
    }
  } catch (error) {
    console.error(redactConnectionError(error, config.databaseUrl).message);
    return 1;
  } finally {
    await pool.close();
  }
}

process.exitCode = await run(process.argv.slice(2));
