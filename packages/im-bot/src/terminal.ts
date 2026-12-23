/**
 * 终端对话（`pnpm chat`）的配置与身份解析。
 *
 * 用途：不接企业微信，直接在终端里以某个员工的身份和机器人对话。链路与机器人相同：
 * 身份 → 签断言 → Portico（assertion 模式，真实的权限、停用名单、审计）→ 大模型（真实调用）。
 * 跳过的只有企业微信那一层（回调加解密、主动发消息、卡片）。
 *
 * 只用于开发和测试：`PORTICO_ENV=production` 时拒绝启动。能运行它的人手里本来就有签名私钥，
 * 可以以任何员工身份签断言；生产环境不该有这样一个入口。
 */
import type { JWK } from "jose";

import { MAX_GROUPS, isValidGroupName, isValidSubjectId, policySourceModeFromEnv } from "@portico/runtime";
import type { PolicySet, PolicySourceMode } from "@portico/runtime";

import type { Caller } from "./agent.ts";
import { BotConfigError } from "./config.ts";

export const DEFAULT_TERMINAL_PORTICO_URL = "http://127.0.0.1:8099/mcp";

export interface TerminalConfig {
  readonly signingKey: JWK;
  readonly issuer: string;
  readonly audience: string;
  readonly porticoUrl: string;
  readonly allowInsecurePorticoUrl: boolean;
  readonly llm: { readonly baseUrl: string; readonly model: string; readonly credential: string };
  readonly policySource: PolicySourceMode;
  /** db 模式才有。 */
  readonly databaseUrl: string | null;
  readonly dbSchema: string | undefined;
  readonly orgId: string;
}

type Env = Readonly<Record<string, string | undefined>>;

function required(env: Env, name: string, hint = ""): string {
  const value = env[name]?.trim() ?? "";
  if (value === "") {
    throw new BotConfigError(`缺少环境变量 ${name}${hint}`);
  }
  return value;
}

/** 读配置。错误信息只写变量名，不回显值。 */
export function parseTerminalConfig(env: Env): TerminalConfig {
  if (env["PORTICO_ENV"] === "production") {
    throw new BotConfigError("终端对话只用于开发和测试，PORTICO_ENV=production 时不能启动");
  }

  let signingKey: unknown;
  try {
    signingKey = JSON.parse(required(env, "PORTICO_BOT_SIGNING_KEY", "（先运行 pnpm bot:keygen）"));
  } catch (error) {
    if (error instanceof BotConfigError) {
      throw error;
    }
    throw new BotConfigError("PORTICO_BOT_SIGNING_KEY 不是合法的 JSON（应为私钥 JWK）");
  }
  if (typeof signingKey !== "object" || signingKey === null || Array.isArray(signingKey)) {
    throw new BotConfigError("PORTICO_BOT_SIGNING_KEY 必须是 JWK 对象");
  }

  let policySource: PolicySourceMode;
  try {
    policySource = policySourceModeFromEnv(env);
  } catch (error) {
    throw new BotConfigError(error instanceof Error ? error.message : "PORTICO_POLICY_SOURCE 不合规");
  }

  const insecure = env["PORTICO_BOT_ALLOW_INSECURE_PORTICO_URL"]?.trim() ?? "";
  if (insecure !== "" && insecure !== "0" && insecure !== "1") {
    throw new BotConfigError("PORTICO_BOT_ALLOW_INSECURE_PORTICO_URL 只能是 0 或 1");
  }
  const url = env["PORTICO_BOT_PORTICO_URL"]?.trim() ?? "";
  const schema = env["PORTICO_DB_SCHEMA"]?.trim() ?? "";
  const orgId = env["PORTICO_ORG_ID"]?.trim() ?? "";

  return {
    signingKey,
    issuer: required(env, "PORTICO_ASSERTION_ISSUER"),
    audience: required(env, "PORTICO_ASSERTION_AUDIENCE"),
    porticoUrl: url === "" ? DEFAULT_TERMINAL_PORTICO_URL : url,
    allowInsecurePorticoUrl: insecure === "1",
    llm: {
      baseUrl: required(env, "PORTICO_LLM_BASE_URL"),
      model: required(env, "PORTICO_LLM_MODEL"),
      credential: required(env, "PORTICO_LLM_API_KEY"),
    },
    policySource,
    databaseUrl: policySource === "db" ? required(env, "PORTICO_DATABASE_URL") : null,
    dbSchema: schema === "" ? undefined : schema,
    orgId: orgId === "" ? "org-demo" : orgId,
  };
}

/** 终端操作者的标识：写进断言的 src_userid，便于追溯是谁在终端里以员工身份发起的。 */
export function terminalOperatorId(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._@-]/g, "-").slice(0, 64);
  return /[A-Za-z0-9]/.test(cleaned) ? cleaned : "terminal";
}

export type TerminalCallerResult =
  | { readonly ok: true; readonly caller: Caller; readonly note?: string }
  | { readonly ok: false; readonly message: string };

/**
 * 解析"以谁的身份对话"。
 *
 * - db 模式（`set` 非 null）：员工、组都以库为准；命令行给的组被忽略。查不到或已停用就拒绝——
 *   与机器人一样，不签断言（Runtime 那边也会拒绝，这里提前说清楚原因）；
 * - code 模式：组由命令行给出（Runtime 在 code 模式下信任断言里的组），按与 Runtime 同一套规则校验。
 */
export function resolveTerminalCaller(
  set: PolicySet | null,
  subjectId: string,
  groupsArg: readonly string[],
  operator: string,
): TerminalCallerResult {
  if (!isValidSubjectId(subjectId)) {
    return { ok: false, message: "工号不合规（1–128 位，字母、数字与 . _ @ : -）" };
  }
  const base = { platform: "cli" as const, platformUserId: terminalOperatorId(operator) };

  if (set !== null) {
    const subject = set.subjects.get(subjectId);
    if (subject === undefined) {
      return { ok: false, message: `库里没有员工 ${subjectId}（db 模式）。先用 pnpm console:import 导入，或者在 Console 里新增。` };
    }
    if (subject.status !== "active") {
      return { ok: false, message: `员工 ${subjectId} 已停用，不能以他的身份对话。` };
    }
    const groups = [...(set.memberships.get(subjectId) ?? [])].sort();
    return {
      ok: true,
      caller: { ...base, entry: { subjectId, displayName: subject.displayName, groups } },
      ...(groupsArg.length > 0 ? { note: "db 模式下组以数据库为准，命令行给的组已忽略。" } : {}),
    };
  }

  if (groupsArg.length > MAX_GROUPS || !groupsArg.every(isValidGroupName)) {
    return { ok: false, message: "组名不合规" };
  }
  const groups = [...new Set(groupsArg)].sort();
  return {
    ok: true,
    caller: { ...base, entry: { subjectId, groups } },
    ...(groups.length === 0 ? { note: "没有给组：code 模式下这个身份拿不到任何权限，所有查询都会被拒绝。" } : {}),
  };
}
