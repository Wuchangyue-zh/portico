/**
 * 第 10 轮复核测试有效性第 5 条：机器人与 Runtime **都在 db 模式、用同一份策略**时的联合验证。
 *
 * 同一个 StaticPolicySource 同时交给：机器人的 PolicyDirectory、Runtime（assertion 模式）的身份桥与停用名单。
 * 停用员工之后：
 *   - 机器人查不到他（不再签断言）；
 *   - 即使机器人还拿着旧的目录结果签了断言（模拟刷新周期内的竞态），Runtime 也拒绝，审计记 SUBJECT_DISABLED。
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { exportJWK, generateKeyPair } from "jose";
import type { JWK } from "jose";

import { buildGroupPolicies, createDemoApp } from "@portico/mock-legacy";
import { GroupPolicy, LocalGateway, StaticPolicySource, parseAssertionKeys, startMcpServer } from "@portico/runtime";
import type { McpServerConfig, PolicySet, RunningMcpServer } from "@portico/runtime";

import {
  Agent,
  AssertionSigner,
  McpPorticoConnector,
  PolicyDirectory,
  type Caller,
  type ChatCompletion,
  type ChatModel,
} from "../src/index.ts";

const ISSUER = "https://bot.portico.test";
const AUDIENCE = "portico";
const NOV = { start_date: "2026-11-01", end_date: "2026-11-22", region: "south-china" };

let signer: AssertionSigner;
let publicJwk: JWK;

beforeAll(async () => {
  const pair = await generateKeyPair("ES256", { extractable: true });
  const privateJwk = { ...(await exportJWK(pair.privateKey)), kid: "bot-1" };
  const exported = await exportJWK(pair.publicKey);
  publicJwk = { kid: "bot-1", alg: "ES256" };
  for (const field of ["kty", "crv", "x", "y"] as const) {
    const value = exported[field];
    if (typeof value === "string") {
      publicJwk[field] = value;
    }
  }
  signer = await AssertionSigner.fromPrivateJwk(privateJwk, { issuer: ISSUER, audience: AUDIENCE });
});

const running: RunningMcpServer[] = [];

afterEach(async () => {
  while (running.length > 0) {
    await running.pop()?.close();
  }
});

function policy(status: "active" | "disabled"): PolicySet {
  return {
    revision: status === "active" ? 1 : 2,
    authoritative: true,
    groups: new Map<string, GroupPolicy>(Object.entries(buildGroupPolicies())),
    subjects: new Map([["U-1001", { displayName: "华南销售", status }]]),
    accounts: new Map([["wecom:zhangsan", "U-1001"]]),
    memberships: new Map([["U-1001", new Set(["portico-sales-south"])]]),
    disabledCapabilities: new Map(),
  };
}

class OneCallModel implements ChatModel {
  #step = 0;

  complete(): Promise<ChatCompletion> {
    this.#step += 1;
    return Promise.resolve(
      this.#step === 1
        ? {
            content: null,
            toolCalls: [{ id: "c1", name: "erp_order_search", arguments: JSON.stringify(NOV) }],
            finishReason: "tool_calls",
            usage: null,
          }
        : { content: "好的", toolCalls: [], finishReason: "stop", usage: null },
    );
  }
}

async function start(source: StaticPolicySource): Promise<{ connector: McpPorticoConnector; gateway: LocalGateway }> {
  const app = createDemoApp({
    auth: { mode: "assertion", issuer: ISSUER, audience: AUDIENCE, keys: parseAssertionKeys(JSON.stringify({ keys: [publicJwk] })) },
    policy: source,
  });
  const config: McpServerConfig = { gatewaySecret: "", orgId: "org-demo", host: "127.0.0.1", port: 0 };
  const server = await startMcpServer({ app, config });
  running.push(server);
  if (!(app.gateway instanceof LocalGateway)) {
    throw new Error("示例应用的网关应当是 LocalGateway");
  }
  return { connector: new McpPorticoConnector(server.url), gateway: app.gateway };
}

describe("机器人与 Runtime 共用 db 策略", () => {
  it("在职：目录查得到，查询成功", async () => {
    const source = new StaticPolicySource(policy("active"));
    const { connector, gateway } = await start(source);
    const entry = await new PolicyDirectory(source).lookup("wecom", "zhangsan");
    expect(entry?.subjectId).toBe("U-1001");
    const caller: Caller = { platform: "wecom", platformUserId: "zhangsan", entry: entry ?? { subjectId: "", groups: [] } };

    const result = await new Agent({ signer, connector, model: new OneCallModel() }).runTurn(caller, "查订单");

    expect(result.kind).toBe("answer");
    const last = (await gateway.auditor.list()).at(-1);
    expect(last).toMatchObject({ actorId: "U-1001", reasonCode: "OK" });
  });

  it("停用后：机器人查不到；拿旧目录结果签的断言也被 Runtime 拒绝（SUBJECT_DISABLED）", async () => {
    const source = new StaticPolicySource(policy("active"));
    const { connector, gateway } = await start(source);
    const stale = await new PolicyDirectory(source).lookup("wecom", "zhangsan");

    source.replace(policy("disabled"));

    expect(await new PolicyDirectory(source).lookup("wecom", "zhangsan")).toBeNull();

    // 拿旧目录结果签断言，直接连 Portico（模拟刷新周期内的竞态）
    const entry = stale ?? { subjectId: "", groups: [] };
    const assertion = await signer.sign({
      subjectId: entry.subjectId,
      groups: entry.groups,
      srcPlatform: "wecom",
      srcUserId: "zhangsan",
    });
    const session = await connector.open(assertion);
    try {
      // 第一道：工具列表里已经没有业务工具（tools/list 按调用人过滤）
      const names = (await session.listTools()).map((tool) => tool.name);
      expect(names).toEqual(["list_capabilities"]);
      // 第二道：就算直接调用，网关也拒绝，并记审计 SUBJECT_DISABLED
      const outcome = await session.callTool("erp_order_search", NOV);
      expect(outcome).toMatchObject({ status: "failed", errorCode: "FORBIDDEN" });
    } finally {
      await session.close();
    }
    const last = (await gateway.auditor.list()).at(-1);
    expect(last).toMatchObject({ actorId: "U-1001", reasonCode: "SUBJECT_DISABLED", decision: "deny" });
  });
});
