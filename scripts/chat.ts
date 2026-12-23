/**
 * 终端对话：`pnpm chat [工号] [组1,组2]`（读取 .env）。
 *
 * 不接企业微信，直接在终端里以某个员工的身份和机器人对话。除企业微信那一层外，链路与机器人相同：
 * 签断言 → Portico（需要先 `pnpm mcp:serve`，assertion 模式）→ 真实的权限、停用名单、审计 → 大模型（真实调用）。
 *
 * 命令：
 *   /as <工号> [组1,组2]   换一个员工（db 模式下组以库为准，可以不写）
 *   /who                   当前身份
 *   /tools                 Portico 给这个身份列出的工具
 *   /verbose               切换：显示每次工具调用与 token 用量
 *   /help                  帮助
 *   /quit                  退出
 *
 * 每个问题单独一轮（与机器人一样，不带上一轮的对话历史）。写操作会先打印完整内容与校验码，
 * 输入"确认"才执行。只用于开发和测试：PORTICO_ENV=production 时拒绝启动。
 *
 * 脚本模式：`pnpm chat U-1001 portico-sales-south --script <文件>`。文件按 UTF-8 读，每行当作一次输入
 * （包括确认提示的回答），空行跳过，`#` 开头是注释；读完就退出。用于可重复的验收。
 * 用文件而不是管道：Windows PowerShell 5.1 往管道里写中文会按 ASCII 编码，内容会变成问号。
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";

import {
  Agent,
  AssertionSigner,
  BotConfigError,
  McpPorticoConnector,
  OpenAiCompatibleChatModel,
  WITHHELD_PREFIX,
  confirmationCode,
  describeOutcome,
  parseTerminalConfig,
  resolveTerminalCaller,
} from "@portico/im-bot";
import type { Caller, TerminalConfig, TurnResult } from "@portico/im-bot";
import { RefreshingPolicySource } from "@portico/runtime";
import { PostgresPolicyLoader, StorePool, preflight, redactConnectionError } from "@portico/store-postgres";

const HELP = `命令：
  /as <工号> [组1,组2]   换一个员工（db 模式下组以库为准，可以不写）
  /who                   当前身份
  /tools                 Portico 给这个身份列出的工具
  /verbose               切换：显示每次工具调用与 token 用量
  /quit                  退出
其他输入都当作员工的问题。每个问题单独一轮，不带上一轮的对话历史。`;

function operatorName(): string {
  try {
    return userInfo().username;
  } catch {
    return "terminal";
  }
}

function splitGroups(text: string | undefined): string[] {
  return (text ?? "")
    .split(",")
    .map((group) => group.trim())
    .filter((group) => group !== "");
}

function withheldBody(text: string): string {
  try {
    const payload = JSON.parse(text) as Record<string, unknown>;
    return Object.hasOwn(payload, "result") ? JSON.stringify(payload["result"], null, 2) : text;
  } catch {
    return text;
  }
}

async function run(): Promise<number> {
  let config: TerminalConfig;
  try {
    config = parseTerminalConfig(process.env);
  } catch (error) {
    console.error(error instanceof BotConfigError ? error.message : "配置错误");
    return 1;
  }

  let signer: AssertionSigner;
  try {
    signer = await AssertionSigner.fromPrivateJwk(config.signingKey, { issuer: config.issuer, audience: config.audience });
  } catch (error) {
    console.error(`PORTICO_BOT_SIGNING_KEY 无效：${error instanceof Error ? error.message : "未知错误"}`);
    return 1;
  }

  let connector: McpPorticoConnector;
  try {
    connector = new McpPorticoConnector(config.porticoUrl, { allowInsecureHttp: config.allowInsecurePorticoUrl });
  } catch (error) {
    console.error(`PORTICO_BOT_PORTICO_URL 不可用：${error instanceof Error ? error.message : "未知错误"}`);
    return 1;
  }

  // db 模式：员工与组从库里读，与 Runtime 用同一份策略（每 10 秒刷新）
  let pool: StorePool | null = null;
  let policy: RefreshingPolicySource | null = null;
  if (config.policySource === "db") {
    const databaseUrl = config.databaseUrl ?? "";
    pool = new StorePool({
      connectionString: databaseUrl,
      ...(config.dbSchema === undefined ? {} : { schema: config.dbSchema }),
      max: 2,
      applicationName: "portico-chat",
    });
    try {
      await preflight(pool, { schema: pool.schema, env: process.env });
      policy = await RefreshingPolicySource.start(new PostgresPolicyLoader(pool, config.orgId));
    } catch (error) {
      console.error(`读取员工目录失败：${redactConnectionError(error, databaseUrl).message}`);
      await pool.close();
      return 1;
    }
  }

  // 闭包里会改写的状态放在对象上：TS 的控制流收窄不跟踪闭包里的赋值
  const state: { caller: Caller | null; verbose: boolean } = { caller: null, verbose: false };
  const model = new OpenAiCompatibleChatModel(config.llm);
  const agent = new Agent({
    signer,
    connector,
    model,
    log: (line) => {
      if (state.verbose) {
        console.error(`  · ${line}`);
      }
    },
  });

  const operator = operatorName();

  const become = (subjectId: string, groups: readonly string[]): boolean => {
    const result = resolveTerminalCaller(policy?.current() ?? null, subjectId, groups, operator);
    if (!result.ok) {
      console.log(`✗ ${result.message}`);
      return false;
    }
    state.caller = result.caller;
    const entry = result.caller.entry;
    console.log(`现在的身份：${entry.subjectId}${entry.displayName === undefined ? "" : `（${entry.displayName}）`}，组：${entry.groups.join("、") || "无"}`);
    if (result.note !== undefined) {
      console.log(`  注意：${result.note}`);
    }
    return true;
  };

  /** 用当前身份连一次 Portico，列出工具。也用来在启动时检查连通性与认证配置。 */
  const listTools = async (who: Caller): Promise<boolean> => {
    try {
      const assertion = await signer.sign({
        subjectId: who.entry.subjectId,
        ...(who.entry.displayName === undefined ? {} : { displayName: who.entry.displayName }),
        groups: who.entry.groups,
        srcPlatform: who.platform,
        srcUserId: who.platformUserId,
      });
      const session = await connector.open(assertion);
      try {
        const tools = await session.listTools();
        console.log(`Portico 列出的工具：${tools.map((tool) => `${tool.name}${tool.isWrite ? "（写）" : ""}`).join("、")}`);
      } finally {
        await session.close();
      }
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.log(`✗ 连不上 Portico（${config.porticoUrl}）：${message.slice(0, 200)}`);
      if (/401|Unauthorized/i.test(message)) {
        console.log("  Portico 没接受断言：确认 pnpm mcp:serve 用的是 PORTICO_AUTH_MODE=assertion，");
        console.log("  并且 PORTICO_ASSERTION_ISSUER / AUDIENCE / PUBLIC_KEYS 与这里一致（都在同一个 .env 里就不会错）。");
      } else {
        console.log("  确认已在另一个终端运行 pnpm mcp:serve。");
      }
      return false;
    }
  };

  const printResult = (result: TurnResult): void => {
    for (const item of result.withheld ?? []) {
      console.log(`${WITHHELD_PREFIX}${item.toolName} 的结果：\n${withheldBody(item.text)}`);
    }
    if (result.kind !== "confirm") {
      console.log(`\n${result.text}`);
    }
    console.log(`  （工具调用 ${String(result.toolCalls)} 次）`);
  };

  console.log(`Portico 终端对话 · 策略来源 ${config.policySource} · 模型 ${config.llm.model} · 终端用户 ${operator}`);
  console.log("输入 /help 查看命令。");

  const argv = process.argv.slice(2);
  const scriptIndex = argv.indexOf("--script");
  let scriptLines: string[] | null = null;
  if (scriptIndex >= 0) {
    const file = argv[scriptIndex + 1];
    if (file === undefined) {
      console.error("--script 后面要跟文件路径");
      return 1;
    }
    try {
      scriptLines = readFileSync(file, "utf8")
        .replace(/^\uFEFF/, "")
        .split(/\r?\n/)
        .map((item) => item.trim())
        .filter((item) => item !== "" && !item.startsWith("#"));
    } catch {
      console.error(`读不了脚本文件 ${file}`);
      return 1;
    }
    argv.splice(scriptIndex, 2);
  }
  const [argSubject, argGroups] = argv;
  if (argSubject !== undefined && become(argSubject, splitGroups(argGroups)) && state.caller !== null) {
    await listTools(state.caller);
  } else if (argSubject === undefined) {
    console.log("先用 /as <工号> 选择身份，例如 /as U-1001 portico-sales-south");
  }

  const queue = scriptLines;
  const rl = queue === null ? createInterface({ input: stdin, output: stdout }) : null;
  /** 读一行输入。脚本模式从文件里取，并把它回显出来；读完（或 Ctrl+C / Ctrl+D）返回 null。 */
  const ask = async (prompt: string): Promise<string | null> => {
    if (queue !== null) {
      const next = queue.shift();
      if (next === undefined) {
        return null;
      }
      console.log(`${prompt}${next}`);
      return next;
    }
    try {
      return (await rl?.question(prompt))?.trim() ?? null;
    } catch {
      return null;
    }
  };
  let exitCode = 0;
  try {
    for (;;) {
      const current = state.caller;
      const prompt = current === null ? "> " : `${current.entry.subjectId}> `;
      const input = await ask(prompt);
      if (input === null) {
        break;
      }
      const line = input.trim();
      if (line === "") {
        continue;
      }

      if (line.startsWith("/")) {
        const [command = "", ...rest] = line.split(/\s+/);
        if (command === "/quit" || command === "/exit") {
          break;
        }
        if (command === "/help") {
          console.log(HELP);
        } else if (command === "/as") {
          const [subjectId, groups] = rest;
          if (subjectId === undefined) {
            console.log("用法：/as <工号> [组1,组2]");
          } else if (become(subjectId, splitGroups(groups)) && state.caller !== null) {
            await listTools(state.caller);
          }
        } else if (command === "/who") {
          console.log(current === null ? "还没有选择身份" : `${current.entry.subjectId}，组：${current.entry.groups.join("、") || "无"}`);
        } else if (command === "/tools") {
          if (current === null) {
            console.log("先用 /as 选择身份");
          } else {
            await listTools(current);
          }
        } else if (command === "/verbose") {
          state.verbose = !state.verbose;
          console.log(`详细日志：${state.verbose ? "开" : "关"}`);
        } else {
          console.log(`不认识的命令 ${command}，输入 /help 查看`);
        }
        continue;
      }

      if (current === null) {
        console.log("先用 /as <工号> 选择身份");
        continue;
      }

      // db 模式：每一轮都按最新策略重新解析身份（停用后 10 秒内生效，与机器人一致）
      let who: Caller = current;
      if (policy !== null) {
        const fresh = resolveTerminalCaller(policy.current(), current.entry.subjectId, [], operator);
        if (!fresh.ok) {
          console.log(`✗ ${fresh.message}`);
          continue;
        }
        who = fresh.caller;
      }

      const result = await agent.runTurn(who, line);
      printResult(result);
      if (result.kind !== "confirm") {
        continue;
      }

      const code = confirmationCode(result.pending);
      if (code === null) {
        console.log("✗ 参数里有超出安全范围的数字，没法生成校验码，不发起确认。");
        continue;
      }
      // 不用 confirmationText：那段文字是给企业微信员工的，会说"点下面卡片上的确认执行"
      console.log(`\n${result.pending.summary}\n校验码：${code}`);
      const answer = (await ask(`输入"确认"执行（校验码 ${code}），其他任何输入取消 > `)) ?? "";
      if (answer !== "确认") {
        console.log("已取消，没有修改任何数据。");
        continue;
      }
      // 幂等键由这里生成，模型给的一律丢掉（与机器人一致）
      const outcome = await agent.executeConfirmed(who, result.pending, `cli:${randomUUID()}`);
      console.log(describeOutcome(result.pending.toolName, outcome));
    }
  } catch (error) {
    console.error(`出错了：${error instanceof Error ? error.name : "未知错误"}`);
    exitCode = 1;
  } finally {
    rl?.close();
    policy?.close();
    await pool?.close();
  }
  return exitCode;
}

process.exitCode = await run();
