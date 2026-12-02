import { describe, expect, it } from "vitest";

import { jwtVerify, importJWK } from "jose";

import { AssertionSigner, BotConfigError, McpPorticoConnector, generateBotKeyPair, parseBotConfig } from "../src/index.ts";

const LLM_CREDENTIAL = "llm-credential-for-test";
const APP_SECRET = "app-secret-for-test";

async function fullEnv(): Promise<Record<string, string>> {
  const pair = await generateBotKeyPair("bot-test");
  return {
    PORTICO_WECOM_CORP_ID: "wwcorp0001",
    PORTICO_WECOM_AGENT_ID: "1000002",
    ["PORTICO_WECOM_AGENT_" + "SECRET"]: APP_SECRET,
    PORTICO_WECOM_CALLBACK_TOKEN: "QDG6eK",
    PORTICO_WECOM_ENCODING_AES_KEY: "jWmYm7qr5nMoAUwZRjGtBxmz3KA1tkAj3ykkR6q2B2C",
    PORTICO_BOT_SIGNING_KEY: JSON.stringify(pair.privateJwk),
    PORTICO_ASSERTION_ISSUER: "https://bot.example.internal",
    PORTICO_ASSERTION_AUDIENCE: "portico",
    PORTICO_BOT_DIRECTORY: JSON.stringify({ "wecom:zhangsan": { sub: "U-1001" } }),
    PORTICO_BOT_PORTICO_URL: "http://127.0.0.1:8099/mcp",
    PORTICO_LLM_BASE_URL: "https://api.deepseek.com",
    PORTICO_LLM_MODEL: "deepseek-flash",
    ["PORTICO_LLM_API_" + "KEY"]: LLM_CREDENTIAL,
  };
}

describe("generateBotKeyPair", () => {
  it("私钥能签、公钥能验；公钥 JWKS 不含私钥字段", async () => {
    const pair = await generateBotKeyPair("bot-2026");
    expect(pair.privateJwk.kid).toBe("bot-2026");
    const [publicJwk] = pair.publicJwks.keys;
    expect(publicJwk).toBeDefined();
    expect(Object.hasOwn(publicJwk ?? {}, "d")).toBe(false);
    expect(publicJwk).toMatchObject({ kty: "EC", crv: "P-256", kid: "bot-2026", alg: "ES256" });

    const signer = await AssertionSigner.fromPrivateJwk(pair.privateJwk, {
      issuer: "https://bot.test",
      audience: "portico",
    });
    const token = await signer.sign({
      subjectId: "U-1001",
      groups: [],
      srcPlatform: "wecom",
      srcUserId: "zhangsan",
    });
    const key = await importJWK(publicJwk ?? {}, "ES256");
    const { payload } = await jwtVerify(token, key, { issuer: "https://bot.test", audience: "portico" });
    expect(payload.sub).toBe("U-1001");
  });

  it("kid 不合规：拒绝", async () => {
    await expect(generateBotKeyPair("bad kid")).rejects.toThrow(BotConfigError);
  });
});

describe("parseBotConfig", () => {
  it("全部齐全：解析成功，默认 127.0.0.1:8100", async () => {
    const config = parseBotConfig(await fullEnv());
    expect(config.host).toBe("127.0.0.1");
    expect(config.port).toBe(8100);
    expect(config.wecom.aesKey.length).toBe(32);
    expect(config.directory?.size).toBe(1);
    expect(config.policySource).toBe("code");
  });

  it("缺任何一项：报变量名", async () => {
    const env = await fullEnv();
    for (const name of Object.keys(env)) {
      const partial: Record<string, string> = { ...env };
      Reflect.deleteProperty(partial, name);
      expect(() => parseBotConfig(partial), name).toThrow(name);
    }
  });

  it("db 模式：不能再配静态目录，需要数据库连接串", async () => {
    const env = await fullEnv();
    expect(() => parseBotConfig({ ...env, PORTICO_POLICY_SOURCE: "db" })).toThrow(/不能再配置 PORTICO_BOT_DIRECTORY/);
    const withoutDirectory: Record<string, string> = { ...env, PORTICO_POLICY_SOURCE: "db" };
    Reflect.deleteProperty(withoutDirectory, "PORTICO_BOT_DIRECTORY");
    expect(() => parseBotConfig(withoutDirectory)).toThrow(/PORTICO_DATABASE_URL/);
    const config = parseBotConfig({ ...withoutDirectory, PORTICO_DATABASE_URL: "postgresql://u@127.0.0.1:5432/portico" });
    expect(config.policySource).toBe("db");
    expect(config.directory).toBeNull();
    expect(config.orgId).toBe("org-demo");
    expect(() => parseBotConfig({ ...env, PORTICO_POLICY_SOURCE: "file" })).toThrow(/PORTICO_POLICY_SOURCE/);
  });

  it("R10-05 / R10-11：读 PORTICO_DB_SCHEMA；明文 http 开关默认关闭，只接受 0 或 1", async () => {
    const env = await fullEnv();
    expect(parseBotConfig(env).dbSchema).toBeUndefined();
    expect(parseBotConfig({ ...env, PORTICO_DB_SCHEMA: "portico_pilot" }).dbSchema).toBe("portico_pilot");
    expect(parseBotConfig(env).allowInsecurePorticoUrl).toBe(false);
    expect(parseBotConfig({ ...env, PORTICO_BOT_ALLOW_INSECURE_PORTICO_URL: "1" }).allowInsecurePorticoUrl).toBe(true);
    expect(() => parseBotConfig({ ...env, PORTICO_BOT_ALLOW_INSECURE_PORTICO_URL: "yes" })).toThrow(
      /PORTICO_BOT_ALLOW_INSECURE_PORTICO_URL/,
    );
  });

  it("R10-11：Portico 地址不是本机时必须 https；本机 http、显式放行的 http 可以", () => {
    expect(() => new McpPorticoConnector("http://10.0.0.5:8099/mcp")).toThrow(/必须用 https/);
    expect(() => new McpPorticoConnector("http://portico.internal/mcp")).toThrow(/必须用 https/);
    expect(() => new McpPorticoConnector("https://portico.internal/mcp")).not.toThrow();
    expect(() => new McpPorticoConnector("http://127.0.0.1:8099/mcp")).not.toThrow();
    expect(() => new McpPorticoConnector("http://localhost:8099/mcp")).not.toThrow();
    expect(() => new McpPorticoConnector("http://10.0.0.5:8099/mcp", { allowInsecureHttp: true })).not.toThrow();
  });

  it("值不合规时，错误信息不回显任何值", async () => {
    const env = await fullEnv();
    const cases: Record<string, string> = {
      PORTICO_BOT_SIGNING_KEY: `{not json ${LLM_CREDENTIAL}`,
      PORTICO_WECOM_ENCODING_AES_KEY: `${APP_SECRET}-short`,
      PORTICO_BOT_DIRECTORY: `{"wecom:x": "${APP_SECRET}"}`,
      PORTICO_BOT_PORT: "99999",
    };
    for (const [name, value] of Object.entries(cases)) {
      let message = "";
      try {
        parseBotConfig({ ...env, [name]: value });
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message, name).not.toBe("");
      expect(message).not.toContain(APP_SECRET);
      expect(message).not.toContain(LLM_CREDENTIAL);
    }
  });
});
