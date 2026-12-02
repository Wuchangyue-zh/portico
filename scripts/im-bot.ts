/**
 * 机器人服务入口：`pnpm bot:serve`（读取 .env）。
 *
 * 链路：企业微信回调 → 验签解密 → 身份目录 → 签断言 → Portico（MCP）→ 大模型 → 主动发消息。
 * 配置见 .env.example 的"IM 机器人"一节。缺任何必填项都以退出码 1 结束，错误里只写变量名。
 *
 * 默认只监听 127.0.0.1:8100。企业微信回调需要公网 HTTPS 地址，由反向代理或隧道转发到这里。
 */
import { once } from "node:events";

import {
  Agent,
  AssertionSigner,
  BotConfigError,
  BotService,
  CachedDirectory,
  McpPorticoConnector,
  PolicyDirectory,
  OpenAiCompatibleChatModel,
  WecomApi,
  createBotHttpServer,
  parseBotConfig,
} from "@portico/im-bot";
import type { BotConfig, IdentityDirectory } from "@portico/im-bot";
import { RefreshingPolicySource } from "@portico/runtime";
import { PostgresPolicyLoader, StorePool, consumerInstanceId, preflight, redactConnectionError } from "@portico/store-postgres";
import { hostname } from "node:os";

const log = (line: string): void => {
  console.error(line);
};

async function run(): Promise<number> {
  let config: BotConfig;
  try {
    config = parseBotConfig(process.env);
  } catch (error) {
    console.error(error instanceof BotConfigError ? error.message : "配置错误");
    return 1;
  }

  let signer: AssertionSigner;
  try {
    signer = await AssertionSigner.fromPrivateJwk(config.signingKey, {
      issuer: config.issuer,
      audience: config.audience,
    });
  } catch (error) {
    console.error(`PORTICO_BOT_SIGNING_KEY 无效：${error instanceof Error ? error.message : "未知错误"}`);
    return 1;
  }

  // 身份目录：code 模式用静态表（加缓存）；db 模式读数据库，每 10 秒刷新（Console 设计 §5.3）
  let connector: McpPorticoConnector;
  try {
    connector = new McpPorticoConnector(config.porticoUrl, { allowInsecureHttp: config.allowInsecurePorticoUrl });
  } catch (error) {
    console.error(`PORTICO_BOT_PORTICO_URL 不可用：${error instanceof Error ? error.message : "未知错误"}`);
    return 1;
  }

  let directory: IdentityDirectory;
  let directorySize: number;
  let pool: StorePool | null = null;
  let policy: RefreshingPolicySource | null = null;
  if (config.policySource === "db") {
    const databaseUrl = config.databaseUrl ?? "";
    pool = new StorePool({
      connectionString: databaseUrl,
      ...(config.dbSchema === undefined ? {} : { schema: config.dbSchema }),
      max: 2,
      applicationName: "portico-im-bot",
    });
    try {
      await preflight(pool, { schema: pool.schema, env: process.env });
      const loader = new PostgresPolicyLoader(pool, config.orgId);
      const instance = consumerInstanceId(hostname(), process.pid);
      policy = await RefreshingPolicySource.start(loader, {
        log,
        heartbeat: (revision) => loader.heartbeat("im-bot", instance, revision),
      });
    } catch (error) {
      console.error(`加载员工目录失败：${redactConnectionError(error, databaseUrl).message}`);
      await pool.close();
      return 1;
    }
    directory = new PolicyDirectory(policy);
    directorySize = policy.current().accounts.size;
  } else if (config.directory !== null) {
    directory = new CachedDirectory(config.directory);
    directorySize = config.directory.size;
  } else {
    console.error("缺少身份目录配置");
    return 1;
  }

  const wecom = new WecomApi({
    corpId: config.wecom.corpId,
    agentId: config.wecom.agentId,
    agentSecret: config.wecom.agentSecret,
  });
  const agent = new Agent({
    signer,
    connector,
    model: new OpenAiCompatibleChatModel(config.llm),
    log,
  });
  const bot = new BotService({
    directory,
    agent,
    messenger: wecom,
    log,
  });
  const http = createBotHttpServer({
    wecom: {
      corpId: config.wecom.corpId,
      agentId: config.wecom.agentId,
      callbackToken: config.wecom.callbackToken,
      aesKey: config.wecom.aesKey,
    },
    bot,
    log,
  });

  http.server.listen(config.port, config.host);
  await once(http.server, "listening");
  log(
    JSON.stringify({
      event: "bot.listening",
      host: config.host,
      port: config.port,
      policy_source: config.policySource,
      directory_entries: directorySize,
    }),
  );

  await new Promise<void>((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
  log(JSON.stringify({ event: "bot.stopping" }));
  await new Promise<void>((resolve) => {
    http.server.close(() => {
      resolve();
    });
  });
  await http.drain();
  policy?.close();
  await pool?.close();
  return 0;
}

process.exitCode = await run();
