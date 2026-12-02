/**
 * 机器人服务的配置：从环境变量读取并校验。错误信息只写变量名，绝不回显变量值。
 */
import { exportJWK, generateKeyPair } from "jose";
import type { JWK } from "jose";

import { policySourceModeFromEnv } from "@portico/runtime";
import type { PolicySourceMode } from "@portico/runtime";

import { parseStaticDirectory } from "./directory.ts";
import type { StaticDirectory } from "./directory.ts";
import { decodeAesKey } from "./wecom/crypto.ts";

export class BotConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BotConfigError";
  }
}

export interface BotConfig {
  readonly host: string;
  readonly port: number;
  readonly wecom: {
    readonly corpId: string;
    readonly agentId: string;
    readonly agentSecret: string;
    readonly callbackToken: string;
    readonly aesKey: Buffer;
  };
  readonly signingKey: JWK;
  readonly issuer: string;
  readonly audience: string;
  /**
   * 身份目录从哪里来（Console 设计 §4）：
   *   - code：`PORTICO_BOT_DIRECTORY` 里的静态表；
   *   - db：数据库（需要 `PORTICO_DATABASE_URL`），此时**不能**再配静态表，免得两份数据不知道以哪份为准。
   */
  readonly policySource: PolicySourceMode;
  /** code 模式才有。 */
  readonly directory: StaticDirectory | null;
  /** db 模式才有。 */
  readonly databaseUrl: string | null;
  /** db 模式的 schema（`PORTICO_DB_SCHEMA`），与 Runtime、Console 一致（第 10 轮复核 R10-05）。 */
  readonly dbSchema: string | undefined;
  /**
   * 允许用明文 http 连接非本机的 Portico（`PORTICO_BOT_ALLOW_INSECURE_PORTICO_URL=1`）。
   * 默认不允许：断言 5 分钟内可重放，明文传输等于把员工身份交给链路上的任何人（R10-11）。
   */
  readonly allowInsecurePorticoUrl: boolean;
  readonly orgId: string;
  readonly porticoUrl: string;
  readonly llm: { readonly baseUrl: string; readonly model: string; readonly credential: string };
}

export const DEFAULT_BOT_HOST = "127.0.0.1";
export const DEFAULT_BOT_PORT = 8100;

type Env = Readonly<Record<string, string | undefined>>;

function required(env: Env, name: string): string {
  const value = env[name]?.trim() ?? "";
  if (value === "") {
    throw new BotConfigError(`缺少环境变量 ${name}`);
  }
  return value;
}

export function parseBotConfig(env: Env): BotConfig {
  const portText = env["PORTICO_BOT_PORT"]?.trim() ?? "";
  const port = portText === "" ? DEFAULT_BOT_PORT : Number(portText);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new BotConfigError("PORTICO_BOT_PORT 必须是 0–65535 的整数");
  }

  let aesKey: Buffer;
  try {
    aesKey = decodeAesKey(required(env, "PORTICO_WECOM_ENCODING_AES_KEY"));
  } catch (error) {
    if (error instanceof BotConfigError) {
      throw error;
    }
    throw new BotConfigError("PORTICO_WECOM_ENCODING_AES_KEY 格式不对（应为 43 位）");
  }

  let signingKey: unknown;
  try {
    signingKey = JSON.parse(required(env, "PORTICO_BOT_SIGNING_KEY"));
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

  let directory: StaticDirectory | null = null;
  let databaseUrl: string | null = null;
  if (policySource === "db") {
    if ((env["PORTICO_BOT_DIRECTORY"]?.trim() ?? "") !== "") {
      throw new BotConfigError("PORTICO_POLICY_SOURCE=db 时不能再配置 PORTICO_BOT_DIRECTORY：员工以数据库为准，请删掉这一项");
    }
    databaseUrl = required(env, "PORTICO_DATABASE_URL");
  } else {
    try {
      directory = parseStaticDirectory(env["PORTICO_BOT_DIRECTORY"]);
    } catch (error) {
      throw new BotConfigError(error instanceof Error ? error.message : "PORTICO_BOT_DIRECTORY 不合规");
    }
  }

  const orgId = env["PORTICO_ORG_ID"]?.trim() ?? "";
  const schema = env["PORTICO_DB_SCHEMA"]?.trim() ?? "";
  const insecure = env["PORTICO_BOT_ALLOW_INSECURE_PORTICO_URL"]?.trim() ?? "";
  if (insecure !== "" && insecure !== "0" && insecure !== "1") {
    throw new BotConfigError("PORTICO_BOT_ALLOW_INSECURE_PORTICO_URL 只能是 0 或 1");
  }

  const host = env["PORTICO_BOT_HOST"]?.trim() ?? "";
  return {
    host: host === "" ? DEFAULT_BOT_HOST : host,
    port,
    wecom: {
      corpId: required(env, "PORTICO_WECOM_CORP_ID"),
      agentId: required(env, "PORTICO_WECOM_AGENT_ID"),
      agentSecret: required(env, "PORTICO_WECOM_AGENT_SECRET"),
      callbackToken: required(env, "PORTICO_WECOM_CALLBACK_TOKEN"),
      aesKey,
    },
    signingKey,
    issuer: required(env, "PORTICO_ASSERTION_ISSUER"),
    audience: required(env, "PORTICO_ASSERTION_AUDIENCE"),
    policySource,
    directory,
    databaseUrl,
    dbSchema: schema === "" ? undefined : schema,
    allowInsecurePorticoUrl: insecure === "1",
    orgId: orgId === "" ? "org-demo" : orgId,
    porticoUrl: required(env, "PORTICO_BOT_PORTICO_URL"),
    llm: {
      baseUrl: required(env, "PORTICO_LLM_BASE_URL"),
      model: required(env, "PORTICO_LLM_MODEL"),
      credential: required(env, "PORTICO_LLM_API_KEY"),
    },
  };
}

export interface BotKeyPair {
  /** 给机器人：PORTICO_BOT_SIGNING_KEY。 */
  readonly privateJwk: JWK;
  /** 给 Portico：PORTICO_ASSERTION_PUBLIC_KEYS。只含公钥字段。 */
  readonly publicJwks: { readonly keys: readonly JWK[] };
}

/** 生成一对 ES256 签名密钥。kid 用于轮换：新旧公钥可以同时放进 JWKS。 */
export async function generateBotKeyPair(kid: string): Promise<BotKeyPair> {
  if (!/^[A-Za-z0-9._:-]{1,64}$/.test(kid)) {
    throw new BotConfigError("kid 不合规（1–64 位，字母、数字与 . _ : -）");
  }
  const pair = await generateKeyPair("ES256", { extractable: true });
  const privateJwk: JWK = { ...(await exportJWK(pair.privateKey)), kid, alg: "ES256" };
  const exported = await exportJWK(pair.publicKey);
  const publicJwk: JWK = { kty: "EC", crv: "P-256", kid, alg: "ES256", use: "sig" };
  for (const field of ["x", "y"] as const) {
    const value = exported[field];
    if (typeof value === "string") {
      publicJwk[field] = value;
    }
  }
  return { privateJwk, publicJwks: { keys: [publicJwk] } };
}
