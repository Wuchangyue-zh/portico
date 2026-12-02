/**
 * Console 的配置（环境变量）。报错只写变量名，不回显值。
 */
import { isValidSubjectId } from "@portico/runtime";

export class ConsoleConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConsoleConfigError";
  }
}

export interface ConsoleConfig {
  readonly databaseUrl: string;
  readonly schema: string | undefined;
  readonly orgId: string;
  readonly host: string;
  readonly port: number;
  readonly publicUrl: string;
  readonly production: boolean;
  /** 生产环境默认关闭一次性登录链接，需要显式打开。 */
  readonly loginLinkEnabled: boolean;
}

export const DEFAULT_CONSOLE_HOST = "127.0.0.1";
export const DEFAULT_CONSOLE_PORT = 8200;

type Env = Readonly<Record<string, string | undefined>>;

const ORG_ID = /^[A-Za-z0-9._:-]{1,64}$/;

export function parseConsoleConfig(env: Env): ConsoleConfig {
  const databaseUrl = env["PORTICO_DATABASE_URL"]?.trim() ?? "";
  if (databaseUrl === "") {
    throw new ConsoleConfigError("Console 需要数据库：缺少环境变量 PORTICO_DATABASE_URL");
  }

  const orgId = env["PORTICO_ORG_ID"]?.trim() ?? "org-demo";
  if (!ORG_ID.test(orgId)) {
    throw new ConsoleConfigError("PORTICO_ORG_ID 不合规（1–64 位，字母、数字与 . _ : -）");
  }

  const hostText = env["PORTICO_CONSOLE_HOST"]?.trim() ?? "";
  const host = hostText === "" ? DEFAULT_CONSOLE_HOST : hostText;

  const portText = env["PORTICO_CONSOLE_PORT"]?.trim() ?? "";
  if (portText !== "" && !/^\d{1,5}$/.test(portText)) {
    throw new ConsoleConfigError("PORTICO_CONSOLE_PORT 必须是 0–65535 的整数");
  }
  const port = portText === "" ? DEFAULT_CONSOLE_PORT : Number(portText);
  if (port > 65_535) {
    throw new ConsoleConfigError("PORTICO_CONSOLE_PORT 必须是 0–65535 的整数");
  }

  const publicText = env["PORTICO_CONSOLE_PUBLIC_URL"]?.trim() ?? "";
  const publicUrl = publicText === "" ? `http://localhost:${String(port)}` : publicText;
  let parsed: URL;
  try {
    parsed = new URL(publicUrl);
  } catch {
    throw new ConsoleConfigError("PORTICO_CONSOLE_PUBLIC_URL 不是合法的 URL");
  }
  const local = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && local)) {
    // __Host- cookie 必须带 Secure：浏览器只在 https 或本机地址上接受
    throw new ConsoleConfigError("PORTICO_CONSOLE_PUBLIC_URL 必须是 https（只有 localhost / 127.0.0.1 允许 http）");
  }
  if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "" || parsed.username !== "") {
    throw new ConsoleConfigError("PORTICO_CONSOLE_PUBLIC_URL 只能是协议加主机（加端口），不能带路径、查询串或账号");
  }

  const production = env["PORTICO_ENV"] === "production";
  const allowLink = env["PORTICO_CONSOLE_ALLOW_LOGIN_LINK"]?.trim() ?? "";
  if (allowLink !== "" && allowLink !== "0" && allowLink !== "1") {
    throw new ConsoleConfigError("PORTICO_CONSOLE_ALLOW_LOGIN_LINK 只能是 0 或 1");
  }
  const loginLinkEnabled = allowLink === "" ? !production : allowLink === "1";

  const schemaText = env["PORTICO_DB_SCHEMA"]?.trim() ?? "";
  return {
    databaseUrl,
    schema: schemaText === "" ? undefined : schemaText,
    orgId,
    host,
    port,
    publicUrl: parsed.origin,
    production,
    loginLinkEnabled,
  };
}

export function checkSubjectId(value: string | undefined): string {
  if (!isValidSubjectId(value)) {
    throw new ConsoleConfigError("工号不合规（1–128 位，字母、数字与 . _ @ : -）");
  }
  return value;
}
