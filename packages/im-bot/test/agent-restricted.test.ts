/**
 * 第 10 轮复核 R10-02 / R10-01：Agent 对受限结果与确认摘要的处理（假的 Portico + 脚本化模型）。
 *
 *   - restricted 结果、以及读不到密级的结果：不回填给模型，收进 withheld；
 *   - confidential 结果照常回填（反向探针：过滤不是一刀切）；
 *   - 写操作的确认摘要包含完整参数，不截断。
 */
import { beforeAll, describe, expect, it } from "vitest";

import {
  Agent,
  AssertionSigner,
  WITHHELD_TOOL_CONTENT,
  generateBotKeyPair,
  parseToolOutcome,
  type Caller,
  type ChatCompletion,
  type ChatMessage,
  type ChatModel,
  type ChatRequest,
  type PorticoConnector,
  type PorticoSession,
  type PorticoTool,
  type ToolOutcome,
} from "../src/index.ts";

const SECRET_VALUE = "SALARY-98765-机密";

const CALLER: Caller = {
  platform: "wecom",
  platformUserId: "zhangsan",
  entry: { subjectId: "U-1001", groups: [] },
};

let signer: AssertionSigner;

beforeAll(async () => {
  const pair = await generateBotKeyPair("bot-test");
  signer = await AssertionSigner.fromPrivateJwk(pair.privateJwk, { issuer: "https://bot.test", audience: "portico" });
});

const READ_TOOL: PorticoTool = {
  name: "hr_salary_search",
  description: "查询工资",
  inputSchema: { type: "object", properties: {} },
  isWrite: false,
};

const WRITE_TOOL: PorticoTool = {
  name: "crm_customer_update_note",
  description: "追加客户备注",
  inputSchema: { type: "object", properties: { note: { type: "string" }, idempotency_key: { type: "string" } } },
  isWrite: true,
};

/** 返回固定结果文本的假 Portico。结果经真实的 parseToolOutcome 解析。 */
function connector(resultText: string): PorticoConnector & { calls: number } {
  const state = { calls: 0 };
  const session: PorticoSession = {
    listTools: () => Promise.resolve([READ_TOOL, WRITE_TOOL]),
    callTool: (): Promise<ToolOutcome> => {
      state.calls += 1;
      return Promise.resolve(parseToolOutcome(resultText));
    },
    close: () => Promise.resolve(),
  };
  return Object.assign(state, { open: () => Promise.resolve(session) });
}

class ScriptedModel implements ChatModel {
  readonly requests: ChatMessage[][] = [];
  readonly #steps: ChatCompletion[];

  constructor(steps: ChatCompletion[]) {
    this.#steps = [...steps];
  }

  complete(request: ChatRequest): Promise<ChatCompletion> {
    this.requests.push([...request.messages]);
    const step = this.#steps.shift();
    return step === undefined ? Promise.reject(new Error("脚本用完了")) : Promise.resolve(step);
  }
}

function callTool(name: string, args: unknown): ChatCompletion {
  return {
    content: null,
    toolCalls: [{ id: "call_1", name, arguments: JSON.stringify(args) }],
    finishReason: "tool_calls",
    usage: null,
  };
}

const ANSWER: ChatCompletion = { content: "已经单独发给你了。", toolCalls: [], finishReason: "stop", usage: null };

function resultText(classification: string | null): string {
  return JSON.stringify({
    status: "succeeded",
    result: { salary: SECRET_VALUE },
    trace_id: "trc_1",
    ...(classification === null ? {} : { data_classification: classification }),
  });
}

describe("R10-02：受限结果不进模型", () => {
  for (const [label, classification] of [
    ["restricted", "restricted"],
    ["缺少密级（按 restricted 处理）", null],
    ["不认识的密级（按 restricted 处理）", "top-secret"],
  ] as const) {
    it(label, async () => {
      const model = new ScriptedModel([callTool("hr_salary_search", {}), ANSWER]);
      const agent = new Agent({ signer, connector: connector(resultText(classification)), model });

      const result = await agent.runTurn(CALLER, "查我的工资");

      expect(result.kind).toBe("answer");
      // 模型收到的所有请求里都没有受限内容
      expect(JSON.stringify(model.requests)).not.toContain(SECRET_VALUE);
      const lastTool = model.requests[1]?.at(-1);
      expect(lastTool?.role === "tool" ? lastTool.content : "").toBe(WITHHELD_TOOL_CONTENT);
      // 原文交给机器人直接发给员工
      expect(result.withheld).toEqual([{ toolName: "hr_salary_search", text: resultText(classification) }]);
    });
  }

  it("反向探针：confidential 照常回填给模型，没有 withheld", async () => {
    const model = new ScriptedModel([callTool("hr_salary_search", {}), ANSWER]);
    const agent = new Agent({ signer, connector: connector(resultText("confidential")), model });

    const result = await agent.runTurn(CALLER, "查我的工资");

    expect(JSON.stringify(model.requests[1])).toContain(SECRET_VALUE);
    expect(result.withheld).toBeUndefined();
  });

  it("失败结果（只有错误码与说明）照常回填", async () => {
    const failed = JSON.stringify({ status: "failed", error: { code: "FORBIDDEN", message: "超出授权范围" } });
    const model = new ScriptedModel([callTool("hr_salary_search", {}), ANSWER]);
    const agent = new Agent({ signer, connector: connector(failed), model });

    const result = await agent.runTurn(CALLER, "查我的工资");

    expect(JSON.stringify(model.requests[1])).toContain("FORBIDDEN");
    expect(result.withheld).toBeUndefined();
  });
});

describe("R10-01：确认摘要包含完整参数", () => {
  it("2000 字的备注原样出现在摘要里，不截断；写操作没有被执行", async () => {
    const note = "跟进记录".repeat(500);
    const target = connector(resultText("confidential"));
    const model = new ScriptedModel([callTool("crm_customer_update_note", { note })]);
    const agent = new Agent({ signer, connector: target, model });

    const result = await agent.runTurn(CALLER, "记一条很长的备注");

    expect(result.kind).toBe("confirm");
    if (result.kind !== "confirm") {
      return;
    }
    expect(result.pending.summary).toContain(JSON.stringify(note));
    expect(result.pending.summary).not.toContain("已截断");
    expect(target.calls).toBe(0);
  });
});
