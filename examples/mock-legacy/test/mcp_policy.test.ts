/**
 * 第 10 轮复核 R10-03 / R10-02：经真实 MCP（HTTP + SDK 客户端）验证——
 *   - list_capabilities 应用停用名单（员工停用、能力停用）；
 *   - 工具调用的成功结果带 data_classification。
 *
 * 用 dev-token 模式只是为了方便带身份；db 策略来源下调用方的组被忽略，身份只看工号。
 */
import { afterEach, describe, expect, it } from "vitest";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { GroupPolicy, StaticPolicySource, parseDevTokens, startMcpServer } from "@portico/runtime";
import type { McpServerConfig, PolicySet, RunningMcpServer } from "@portico/runtime";

import { buildGroupPolicies, createDemoApp } from "../src/index.ts";

const ACTIVE_TOKEN = "dev-token-active-000001";
const DISABLED_TOKEN = "dev-token-disabled-00002";
const TOKENS = parseDevTokens(
  JSON.stringify({
    [ACTIVE_TOKEN]: { sub: "U-1001", groups: ["portico-sales-south"] },
    [DISABLED_TOKEN]: { sub: "U-1002", groups: ["portico-sales-south"] },
  }),
);
const NOV = { start_date: "2026-11-01", end_date: "2026-11-22" };

function policySet(disabledCapabilities: ReadonlyMap<string, string> = new Map()): PolicySet {
  const groups = new Map<string, GroupPolicy>(Object.entries(buildGroupPolicies()));
  return {
    revision: 1,
    authoritative: true,
    groups,
    subjects: new Map([
      ["U-1001", { displayName: "华南销售", status: "active" as const }],
      ["U-1002", { displayName: "已停用", status: "disabled" as const }],
    ]),
    accounts: new Map(),
    memberships: new Map([
      ["U-1001", new Set(["portico-sales-south"])],
      ["U-1002", new Set(["portico-sales-south"])],
    ]),
    disabledCapabilities,
  };
}

const running: RunningMcpServer[] = [];

afterEach(async () => {
  while (running.length > 0) {
    await running.pop()?.close();
  }
});

function listenConfig(): McpServerConfig {
  return { gatewaySecret: "", orgId: "org-demo", host: "127.0.0.1", port: 0 };
}

async function serve(set: PolicySet): Promise<string> {
  const app = createDemoApp({ auth: { mode: "dev-token", tokens: TOKENS }, policy: new StaticPolicySource(set) });
  const server = await startMcpServer({ app, config: listenConfig() });
  running.push(server);
  return server.url;
}

async function callAs(url: string, token: string, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const client = new Client({ name: "policy-mcp-test", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  try {
    const result = await client.callTool({ name, arguments: args });
    const content = (result as { content?: { text?: string }[] }).content;
    return JSON.parse(content?.[0]?.text ?? "{}") as Record<string, unknown>;
  } finally {
    await client.close();
  }
}

function capabilityIds(payload: Record<string, unknown>): string[] {
  const list = payload["capabilities"];
  return Array.isArray(list)
    ? list.map((item: unknown) => String((item as Record<string, unknown>)["capability_id"])).sort()
    : [];
}

describe("R10-03：list_capabilities 应用停用名单", () => {
  it("在职员工看得到两个能力（反向探针：过滤不是一刀切）", async () => {
    const url = await serve(policySet());
    expect(capabilityIds(await callAs(url, ACTIVE_TOKEN, "list_capabilities", {}))).toEqual([
      "crm.customer.update_note",
      "erp.order.search",
    ]);
  });

  it("停用的员工：组成员关系还在，但列表为空", async () => {
    const url = await serve(policySet());
    expect(capabilityIds(await callAs(url, DISABLED_TOKEN, "list_capabilities", {}))).toEqual([]);
  });

  it("停用的能力：对所有人都不列出", async () => {
    const url = await serve(policySet(new Map([["erp.order.search", "维护"]])));
    expect(capabilityIds(await callAs(url, ACTIVE_TOKEN, "list_capabilities", {}))).toEqual([
      "crm.customer.update_note",
    ]);
  });
});

describe("R10-02：成功结果带 data_classification", () => {
  it("erp.order.search 的结果标为 confidential；失败结果不带", async () => {
    const url = await serve(policySet());
    const ok = await callAs(url, ACTIVE_TOKEN, "erp_order_search", { ...NOV, region: "south-china" });
    expect(ok["status"]).toBe("succeeded");
    expect(ok["data_classification"]).toBe("confidential");

    const denied = await callAs(url, ACTIVE_TOKEN, "erp_order_search", { ...NOV, region: "north-china" });
    expect(denied["status"]).toBe("failed");
    expect(Object.hasOwn(denied, "data_classification")).toBe(false);
  });
});
