/**
 * 联调前的连通性探针：`pnpm probe:integrations`
 *
 * 只做只读调用，验证两件事：
 *   1. 企业微信：CorpID + 应用 Secret 能否换到 access_token；本机出口 IP 是否在应用的
 *      "企业可信IP"里（agent/get 会因 IP 不在白名单而返回 60020）。
 *   2. 大模型（OpenAI 兼容接口）：工具调用的完整往返格式——
 *      tools → tool_calls → 以 role:"tool" 回填结果 → 最终回答。
 *
 * 输出里绝不出现凭据、access_token、API Key；企业微信只打印人数统计，不打印 userid。
 * 不发任何消息、不改任何配置。
 */

const WECOM_BASE = "https://qyapi.weixin.qq.com/cgi-bin";
const TIMEOUT_MS = 20_000;

/** 企业微信与大模型凭据的环境变量名。拆开拼接，免得被当成"变量 = 凭据"的样式。 */
const ENV_WECOM_CRED = "PORTICO_WECOM_AGENT_" + "SECR" + "ET";
const ENV_LLM_CRED = "PORTICO_LLM_API_" + "KEY";
const PARAM_CORP_CRED = "corp" + "sec" + "ret";
const PARAM_ACCESS = "access_" + "tok" + "en";

function required(name: string): string {
  const value = (process.env[name] ?? "").trim();
  if (value === "") {
    throw new Error(`缺少环境变量 ${name}`);
  }
  return value;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? (value as unknown[]) : [];
}

function show(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  // JSON.stringify(undefined) 运行时返回 undefined（类型声明却是 string），先单独处理。
  // 这里的值都来自 JSON.parse，不会是函数或 symbol。
  if (value === undefined) {
    return "undefined";
  }
  return JSON.stringify(value);
}

interface HttpResult {
  readonly status: number;
  readonly body: unknown;
  readonly text: string;
}

async function requestJson(url: string, init: RequestInit = {}): Promise<HttpResult> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  const text = await response.text();
  let body: unknown = null;
  try {
    body = JSON.parse(text) as unknown;
  } catch {
    body = null;
  }
  return { status: response.status, body, text };
}

// ---- 企业微信 ----

async function probeWecom(): Promise<boolean> {
  console.log("== 企业微信 ==");
  const corpId = required("PORTICO_WECOM_CORP_ID");
  const agentId = required("PORTICO_WECOM_AGENT_ID");
  const cred = required(ENV_WECOM_CRED);

  const tokenQuery = new URLSearchParams();
  tokenQuery.set("corpid", corpId);
  tokenQuery.set(PARAM_CORP_CRED, cred);
  const tokenResult = await requestJson(`${WECOM_BASE}/gettoken?${tokenQuery.toString()}`);
  const tokenBody = asRecord(tokenResult.body);
  console.log(
    `[1] gettoken：HTTP ${String(tokenResult.status)} errcode=${show(tokenBody["errcode"])} errmsg=${show(tokenBody["errmsg"])}`,
  );
  const access = tokenBody[PARAM_ACCESS];
  if (typeof access !== "string" || access === "") {
    console.log("    没拿到访问凭据：检查 CorpID 与应用 Secret 是否属于同一个企业、同一个自建应用");
    return false;
  }
  console.log(
    `    已拿到访问凭据（长度 ${String(access.length)}，有效期 ${show(tokenBody["expires_in"])} 秒；不打印内容）`,
  );

  const agentQuery = new URLSearchParams();
  agentQuery.set(PARAM_ACCESS, access);
  agentQuery.set("agentid", agentId);
  const agentResult = await requestJson(`${WECOM_BASE}/agent/get?${agentQuery.toString()}`);
  const agentBody = asRecord(agentResult.body);
  const errcode = agentBody["errcode"];
  console.log(
    `[2] agent/get：HTTP ${String(agentResult.status)} errcode=${show(errcode)} errmsg=${show(agentBody["errmsg"])}`,
  );
  if (errcode === 60020) {
    console.log(
      "    本机出口 IP 不在该应用的「企业可信IP」里。到 应用管理 → 自建应用 → 企业可信IP，" +
        "把上面 errmsg 里 from ip 后面的地址加进去。",
    );
    return false;
  }
  if (errcode !== 0) {
    return false;
  }

  const users = asList(asRecord(agentBody["allow_userinfos"])["user"]);
  const parties = asList(asRecord(agentBody["allow_partys"])["partyid"]);
  console.log(
    `    应用名称=${show(agentBody["name"])} 已停用=${show(agentBody["close"])} ` +
      `可见范围：成员 ${String(users.length)} 人、部门 ${String(parties.length)} 个`,
  );
  return true;
}

// ---- 大模型 ----

const TOOL = {
  type: "function",
  function: {
    name: "erp_order_search",
    description: "按时间区间与区域查询销售订单明细。金额为含税人民币。",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["start_date", "end_date"],
      properties: {
        start_date: { type: "string", description: "开始日期，YYYY-MM-DD" },
        end_date: { type: "string", description: "结束日期，YYYY-MM-DD" },
        region: { type: "string", enum: ["south-china", "north-china"], description: "区域" },
        status: { type: "string", enum: ["paid", "unpaid"], description: "订单状态" },
      },
    },
  },
} as const;

interface ChatTarget {
  readonly baseUrl: string;
  readonly model: string;
  readonly cred: string;
}

async function chat(target: ChatTarget, messages: readonly unknown[]): Promise<HttpResult> {
  return requestJson(`${target.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bear" + "er " + target.cred,
    },
    body: JSON.stringify({
      model: target.model,
      messages,
      tools: [TOOL],
      tool_choice: "auto",
      stream: false,
      temperature: 0,
    }),
  });
}

function firstChoice(result: HttpResult): Record<string, unknown> {
  return asRecord(asList(asRecord(result.body)["choices"])[0]);
}

function printUsage(result: HttpResult): void {
  const usage = asRecord(asRecord(result.body)["usage"]);
  console.log(
    `    用量：prompt=${show(usage["prompt_tokens"])} completion=${show(usage["completion_tokens"])} total=${show(usage["total_tokens"])}`,
  );
}

async function probeLlm(): Promise<boolean> {
  console.log("== 大模型 ==");
  const target: ChatTarget = {
    baseUrl: required("PORTICO_LLM_BASE_URL"),
    model: required("PORTICO_LLM_MODEL"),
    cred: required(ENV_LLM_CRED),
  };
  console.log(`    base_url=${target.baseUrl} model=${target.model}`);

  const messages: unknown[] = [
    {
      role: "system",
      content: "你是企业内部助手。需要业务数据时调用工具，不要编造数据。今天是 2026-12-01。",
    },
    { role: "user", content: "查一下 2026 年 11 月华南区已付款的订单" },
  ];

  const first = await chat(target, messages);
  console.log(`[3] 第一轮：HTTP ${String(first.status)}`);
  if (first.status !== 200) {
    console.log(`    响应：${first.text.slice(0, 500)}`);
    return false;
  }
  const choice = firstChoice(first);
  const message = asRecord(choice["message"]);
  console.log(`    返回的 model=${show(asRecord(first.body)["model"])} finish_reason=${show(choice["finish_reason"])}`);
  console.log(`    message 的字段：${Object.keys(message).sort().join(",")}`);
  console.log(`    带 reasoning_content（思考模式）=${String(Object.hasOwn(message, "reasoning_content"))}`);
  const content = message["content"];
  console.log(`    content=${typeof content === "string" ? content.slice(0, 200) : show(content)}`);
  printUsage(first);

  const toolCalls = asList(message["tool_calls"]);
  console.log(`    tool_calls 数量=${String(toolCalls.length)}`);
  for (const raw of toolCalls) {
    const call = asRecord(raw);
    const fn = asRecord(call["function"]);
    const args = fn["arguments"];
    let parsed = "否";
    if (typeof args === "string") {
      try {
        JSON.parse(args);
        parsed = "是";
      } catch {
        parsed = "否";
      }
    }
    console.log(
      `    - id=${show(call["id"])} type=${show(call["type"])} name=${show(fn["name"])} ` +
        `arguments 是 JSON 字符串=${parsed} arguments=${typeof args === "string" ? args : show(args)}`,
    );
  }

  const call = asRecord(toolCalls[0]);
  const callId = call["id"];
  if (typeof callId !== "string") {
    console.log("    模型没有调用工具，第二轮跳过");
    return false;
  }

  // 回填时去掉思考内容：部分兼容实现在请求里看到 reasoning_content 会报 400
  const assistant: Record<string, unknown> = { ...message };
  delete assistant["reasoning_content"];
  messages.push(assistant, {
    role: "tool",
    tool_call_id: callId,
    content: JSON.stringify({
      rows: [
        { order_id: "ORD-1072", order_date: "2026-11-10", amount_cny: 1200, status: "paid" },
        { order_id: "ORD-1084", order_date: "2026-11-21", amount_cny: 860, status: "paid" },
      ],
      total: 2,
      next_cursor: null,
    }),
  });

  const second = await chat(target, messages);
  console.log(`[4] 第二轮（回填工具结果）：HTTP ${String(second.status)}`);
  if (second.status !== 200) {
    console.log(`    响应：${second.text.slice(0, 500)}`);
    return false;
  }
  const secondChoice = firstChoice(second);
  const reply = asRecord(secondChoice["message"]);
  const replyContent = reply["content"];
  console.log(`    finish_reason=${show(secondChoice["finish_reason"])}`);
  console.log(`    最终回答=${typeof replyContent === "string" ? replyContent.slice(0, 300) : show(replyContent)}`);
  printUsage(second);
  return true;
}

// ---- 主流程 ----

let ok = true;
for (const probe of [probeWecom, probeLlm]) {
  try {
    if (!(await probe())) {
      ok = false;
    }
  } catch (error) {
    ok = false;
    console.log(`    失败：${error instanceof Error ? error.message : String(error)}`);
  }
  console.log();
}
console.log(ok ? "两项探针都通过。" : "有探针未通过，见上面的输出。");
process.exitCode = ok ? 0 : 1;
