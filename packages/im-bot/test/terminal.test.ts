import { describe, expect, it } from "vitest";

import { GroupPolicy } from "@portico/runtime";
import type { PolicySet } from "@portico/runtime";

import {
  BotConfigError,
  DEFAULT_TERMINAL_PORTICO_URL,
  generateBotKeyPair,
  parseTerminalConfig,
  resolveTerminalCaller,
  terminalOperatorId,
} from "../src/index.ts";

const LLM_CREDENTIAL = "llm-credential-for-terminal-test";

async function env(): Promise<Record<string, string>> {
  const pair = await generateBotKeyPair("bot-test");
  return {
    PORTICO_BOT_SIGNING_KEY: JSON.stringify(pair.privateJwk),
    PORTICO_ASSERTION_ISSUER: "https://bot.example.internal",
    PORTICO_ASSERTION_AUDIENCE: "portico",
    PORTICO_LLM_BASE_URL: "https://api.deepseek.com",
    PORTICO_LLM_MODEL: "deepseek-flash",
    ["PORTICO_LLM_API_" + "KEY"]: LLM_CREDENTIAL,
  };
}

describe("parseTerminalConfig", () => {
  it("不需要任何企业微信配置；Portico 地址缺省为本机", async () => {
    const config = parseTerminalConfig(await env());
    expect(config.porticoUrl).toBe(DEFAULT_TERMINAL_PORTICO_URL);
    expect(config.policySource).toBe("code");
    expect(config.databaseUrl).toBeNull();
    expect(config.orgId).toBe("org-demo");
  });

  it("生产环境拒绝启动", async () => {
    const base = await env();
    expect(() => parseTerminalConfig({ ...base, PORTICO_ENV: "production" })).toThrow(/只用于开发和测试/);
  });

  it("缺签名私钥时提示先运行 bot:keygen；db 模式要数据库", async () => {
    const base = await env();
    const withoutKey: Record<string, string> = { ...base };
    Reflect.deleteProperty(withoutKey, "PORTICO_BOT_SIGNING_KEY");
    expect(() => parseTerminalConfig(withoutKey)).toThrow(/bot:keygen/);
    expect(() => parseTerminalConfig({ ...base, PORTICO_POLICY_SOURCE: "db" })).toThrow(/PORTICO_DATABASE_URL/);
  });

  it("错误信息不回显值", async () => {
    let message = "";
    try {
      parseTerminalConfig({ ...(await env()), PORTICO_BOT_SIGNING_KEY: `{not json ${LLM_CREDENTIAL}` });
    } catch (error) {
      message = error instanceof BotConfigError ? error.message : String(error);
    }
    expect(message).toContain("PORTICO_BOT_SIGNING_KEY");
    expect(message).not.toContain(LLM_CREDENTIAL);
  });
});

describe("terminalOperatorId", () => {
  it("清理成断言允许的字符；全是非法字符时用 terminal", () => {
    expect(terminalOperatorId("wuchangyue")).toBe("wuchangyue");
    expect(terminalOperatorId("DOMAIN\\张三")).toBe("DOMAIN---");
    expect(terminalOperatorId("张三")).toBe("terminal");
  });
});

describe("resolveTerminalCaller", () => {
  const set: PolicySet = {
    revision: 1,
    authoritative: true,
    groups: new Map([["portico-sales-south", new GroupPolicy({ permissions: ["erp.order.read"] })]]),
    subjects: new Map([
      ["U-1001", { displayName: "华南销售", status: "active" as const }],
      ["U-1002", { displayName: "李四", status: "disabled" as const }],
    ]),
    accounts: new Map(),
    memberships: new Map([["U-1001", new Set(["portico-sales-south"])]]),
    disabledCapabilities: new Map(),
  };

  it("db 模式：组以库为准，命令行给的组被忽略并提示；平台标为 cli", () => {
    const result = resolveTerminalCaller(set, "U-1001", ["portico-sales-north"], "wuchangyue");
    expect(result).toEqual({
      ok: true,
      caller: {
        platform: "cli",
        platformUserId: "wuchangyue",
        entry: { subjectId: "U-1001", displayName: "华南销售", groups: ["portico-sales-south"] },
      },
      note: "db 模式下组以数据库为准，命令行给的组已忽略。",
    });
  });

  it("db 模式：未登记、已停用都拒绝", () => {
    expect(resolveTerminalCaller(set, "U-9999", [], "op")).toMatchObject({ ok: false });
    expect(resolveTerminalCaller(set, "U-1002", [], "op")).toMatchObject({ ok: false, message: expect.stringContaining("已停用") as unknown });
  });

  it("code 模式：用命令行给的组；不合规的工号或组拒绝；没给组时提示", () => {
    const ok = resolveTerminalCaller(null, "U-1001", ["portico-sales-south", "portico-sales-south"], "op");
    expect(ok).toMatchObject({ ok: true, caller: { entry: { subjectId: "U-1001", groups: ["portico-sales-south"] } } });
    expect(resolveTerminalCaller(null, "U 1001", [], "op")).toMatchObject({ ok: false });
    expect(resolveTerminalCaller(null, "U-1001", ["a\u200b"], "op")).toMatchObject({ ok: false });
    expect(resolveTerminalCaller(null, "U-1001", [], "op")).toMatchObject({ ok: true, note: expect.stringContaining("拿不到任何权限") as unknown });
  });
});
