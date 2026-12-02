import { describe, expect, it } from "vitest";

import {
  BotService,
  CARD_KEY_CANCEL,
  CARD_KEY_CONFIRM,
  ConfirmationStore,
  StaticDirectory,
  TEXT_BUSY,
  TEXT_CANCELLED,
  TEXT_CONFIRM_GONE,
  TEXT_CONFIRM_TOO_LONG,
  WITHHELD_PREFIX,
  chunkUtf8,
  confirmationCode,
  confirmationText,
  TEXT_IDENTITY_CHANGED,
  TEXT_INTERNAL,
  TEXT_NOT_ENROLLED,
  TEXT_NOT_OWNER,
  describeOutcome,
  idempotencyKeyForCard,
  type Caller,
  type ConfirmCard,
  type IdentityDirectory,
  type Messenger,
  type PendingWrite,
  type ToolOutcome,
  type TurnResult,
  type TurnRunner,
} from "../src/index.ts";

const WRITE: PendingWrite = {
  toolName: "crm_customer_update_note",
  args: { customer_id: "C-1001", note: "下周回访", expected_version: 3 },
  summary: "确认",
};

const TABLE = {
  "wecom:zhangsan": { sub: "U-1001", groups: ["portico-sales-south"] },
  "wecom:lisi": { sub: "U-1002", groups: ["portico-sales-north"] },
};

class FakeMessenger implements Messenger {
  readonly texts: { to: string; text: string }[] = [];
  readonly cards: { to: string; card: ConfirmCard }[] = [];
  failCards = false;

  sendText(to: string, text: string): Promise<void> {
    this.texts.push({ to, text });
    return Promise.resolve();
  }

  sendConfirmCard(to: string, card: ConfirmCard): Promise<void> {
    if (this.failCards) {
      return Promise.reject(new Error("发送失败"));
    }
    this.cards.push({ to, card });
    return Promise.resolve();
  }
}

class FakeAgent implements TurnRunner {
  readonly turns: { caller: Caller; question: string }[] = [];
  readonly executions: { caller: Caller; write: PendingWrite; key: string }[] = [];
  next: TurnResult = { kind: "answer", text: "好的", toolCalls: 0 };
  outcome: ToolOutcome = { status: "succeeded", text: '{"status":"succeeded","result":{"new_version":4}}' };
  gate: Promise<void> | null = null;

  async runTurn(caller: Caller, question: string): Promise<TurnResult> {
    this.turns.push({ caller, question });
    if (this.gate !== null) {
      await this.gate;
    }
    return this.next;
  }

  executeConfirmed(caller: Caller, write: PendingWrite, key: string): Promise<ToolOutcome> {
    this.executions.push({ caller, write, key });
    return Promise.resolve(this.outcome);
  }
}

function setup(directory: IdentityDirectory = new StaticDirectory(TABLE)): {
  bot: BotService;
  agent: FakeAgent;
  messenger: FakeMessenger;
  clock: { now: number };
} {
  const agent = new FakeAgent();
  const messenger = new FakeMessenger();
  const clock = { now: 1_000_000 };
  let seq = 0;
  const bot = new BotService({
    directory,
    agent,
    messenger,
    confirmations: new ConfirmationStore(),
    now: () => clock.now,
    newTaskId: () => `pc_task${String((seq += 1))}`,
  });
  return { bot, agent, messenger, clock };
}

const text = (fromUser: string, content: string, msgId = "1") =>
  ({ kind: "text", fromUser, content, msgId, createTime: 0 }) as const;
const click = (fromUser: string, taskId: string, eventKey: string) =>
  ({ kind: "card_click", fromUser, taskId, eventKey, createTime: 0 }) as const;

describe("BotService：文本消息", () => {
  it("已开通：带目录里的工号跑一轮，把回答发回去", async () => {
    const { bot, agent, messenger } = setup();
    await bot.dispatch(text("zhangsan", "查订单"));
    expect(agent.turns[0]?.caller).toEqual({
      platform: "wecom",
      platformUserId: "zhangsan",
      entry: { subjectId: "U-1001", groups: ["portico-sales-south"] },
    });
    expect(messenger.texts).toEqual([{ to: "zhangsan", text: "好的" }]);
  });

  it("未开通：只回'未开通'，不调用大模型", async () => {
    const { bot, agent, messenger } = setup();
    await bot.dispatch(text("wangwu", "查订单"));
    expect(agent.turns).toHaveLength(0);
    expect(messenger.texts).toEqual([{ to: "wangwu", text: TEXT_NOT_ENROLLED }]);
  });

  it("同一条消息被平台重推（同 MsgId）：只处理一次", async () => {
    const { bot, agent } = setup();
    await bot.dispatch(text("zhangsan", "查订单", "42"));
    await bot.dispatch(text("zhangsan", "查订单", "42"));
    expect(agent.turns).toHaveLength(1);
  });

  it("同一个人上一轮没结束又发消息：回'还在处理'", async () => {
    const { bot, agent, messenger } = setup();
    let release: () => void = () => undefined;
    agent.gate = new Promise((resolve) => {
      release = resolve;
    });
    const first = bot.dispatch(text("zhangsan", "查订单", "1"));
    await bot.dispatch(text("zhangsan", "再查", "2"));
    expect(messenger.texts).toEqual([{ to: "zhangsan", text: TEXT_BUSY }]);
    release();
    await first;
    expect(agent.turns).toHaveLength(1);
  });

  it("目录查询出错：回通用错误，不抛出", async () => {
    const broken: IdentityDirectory = { lookup: () => Promise.reject(new Error("通讯录挂了")) };
    const { bot, messenger } = setup(broken);
    await expect(bot.dispatch(text("zhangsan", "查订单"))).resolves.toBeUndefined();
    expect(messenger.texts).toEqual([{ to: "zhangsan", text: TEXT_INTERNAL }]);
  });
});

describe("BotService：写操作确认", () => {
  async function pending(): Promise<ReturnType<typeof setup> & { taskId: string }> {
    const context = setup();
    context.agent.next = { kind: "confirm", pending: WRITE, text: "确认", toolCalls: 1 };
    await context.bot.dispatch(text("zhangsan", "给 C-1001 记一条"));
    const taskId = context.messenger.cards[0]?.card.taskId ?? "";
    return { ...context, taskId };
  }

  it("模型选了写工具：先发完整内容（带校验码），再发只含操作名与校验码的卡片", async () => {
    const { messenger, taskId } = await pending();
    expect(taskId).toBe("pc_task1");
    const code = confirmationCode(WRITE);
    expect(code).toMatch(/^[0-9A-F]{8}$/);
    expect(messenger.texts.at(-1)).toEqual({ to: "zhangsan", text: confirmationText(WRITE, code ?? "") });
    expect(messenger.cards[0]?.card.fields).toEqual([
      { key: "操作", value: "crm_customer_update_note" },
      { key: "校验码", value: code },
    ]);
  });

  it("R10-01：内容放不进一条消息时不发起确认，也不截断", async () => {
    const context = setup();
    const long: PendingWrite = {
      ...WRITE,
      args: { ...WRITE.args, note: "很长的备注".repeat(200) },
      summary: `这一步会修改数据：${"很长的备注".repeat(200)}`,
    };
    context.agent.next = { kind: "confirm", pending: long, text: "确认", toolCalls: 1 };
    await context.bot.dispatch(text("zhangsan", "记一条很长的"));
    expect(context.messenger.cards).toHaveLength(0);
    expect(context.messenger.texts).toEqual([{ to: "zhangsan", text: TEXT_CONFIRM_TOO_LONG }]);
    // 没有留下可点的待确认项
    await context.bot.dispatch(click("zhangsan", "pc_task1", CARD_KEY_CONFIRM));
    expect(context.agent.executions).toHaveLength(0);
  });

  it("R10-01 反向探针：恰好放得下（2048 字节以内）就正常发起，完整内容原样发出", async () => {
    const context = setup();
    const head = confirmationText({ ...WRITE, summary: "" }, "00000000");
    const room = 2048 - Buffer.byteLength(head, "utf8");
    const summary = "a".repeat(room);
    const fit: PendingWrite = { ...WRITE, summary };
    context.agent.next = { kind: "confirm", pending: fit, text: "确认", toolCalls: 1 };
    await context.bot.dispatch(text("zhangsan", "记一条"));
    expect(context.messenger.cards).toHaveLength(1);
    const sent = context.messenger.texts.at(-1)?.text ?? "";
    expect(Buffer.byteLength(sent, "utf8")).toBe(2048);
    expect(sent).toContain(summary);
  });

  it("发起人点确认：执行一次，幂等键由卡片派生；再点一次失效", async () => {
    const { bot, agent, messenger, taskId } = await pending();
    await bot.dispatch(click("zhangsan", taskId, CARD_KEY_CONFIRM));
    expect(agent.executions).toHaveLength(1);
    expect(agent.executions[0]?.key).toBe(idempotencyKeyForCard(taskId));
    expect(agent.executions[0]?.caller.entry.subjectId).toBe("U-1001");
    expect(messenger.texts.at(-1)?.text).toContain("已执行完成");

    await bot.dispatch(click("zhangsan", taskId, CARD_KEY_CONFIRM));
    expect(agent.executions).toHaveLength(1);
    expect(messenger.texts.at(-1)?.text).toBe(TEXT_CONFIRM_GONE);
  });

  it("别人点确认：拒绝，且不把发起人的确认作废", async () => {
    const { bot, agent, messenger, taskId } = await pending();
    await bot.dispatch(click("lisi", taskId, CARD_KEY_CONFIRM));
    expect(agent.executions).toHaveLength(0);
    expect(messenger.texts.at(-1)).toEqual({ to: "lisi", text: TEXT_NOT_OWNER });

    await bot.dispatch(click("zhangsan", taskId, CARD_KEY_CONFIRM));
    expect(agent.executions).toHaveLength(1);
  });

  it("取消：不执行；之后再点确认也无效", async () => {
    const { bot, agent, messenger, taskId } = await pending();
    await bot.dispatch(click("zhangsan", taskId, CARD_KEY_CANCEL));
    expect(messenger.texts.at(-1)?.text).toBe(TEXT_CANCELLED);
    await bot.dispatch(click("zhangsan", taskId, CARD_KEY_CONFIRM));
    expect(agent.executions).toHaveLength(0);
  });

  it("超过 10 分钟：失效", async () => {
    const { bot, agent, clock, messenger, taskId } = await pending();
    clock.now += 10 * 60_000;
    await bot.dispatch(click("zhangsan", taskId, CARD_KEY_CONFIRM));
    expect(agent.executions).toHaveLength(0);
    expect(messenger.texts.at(-1)?.text).toBe(TEXT_CONFIRM_GONE);
  });

  it("未知卡片、未知按钮：不执行", async () => {
    const { bot, agent, taskId } = await pending();
    await bot.dispatch(click("zhangsan", "pc_forged", CARD_KEY_CONFIRM));
    await bot.dispatch(click("zhangsan", taskId, "delete_everything"));
    expect(agent.executions).toHaveLength(0);
  });

  it("发卡片后员工工号变了：确认作废", async () => {
    let subject = "U-1001";
    const directory: IdentityDirectory = {
      lookup: () => Promise.resolve({ subjectId: subject, groups: [] }),
    };
    const context = setup(directory);
    context.agent.next = { kind: "confirm", pending: WRITE, text: "确认", toolCalls: 1 };
    await context.bot.dispatch(text("zhangsan", "记一条"));
    subject = "U-9999";
    await context.bot.dispatch(click("zhangsan", "pc_task1", CARD_KEY_CONFIRM));
    expect(context.agent.executions).toHaveLength(0);
    expect(context.messenger.texts.at(-1)?.text).toBe(TEXT_IDENTITY_CHANGED);
  });

  it("发卡片后员工被停用：确认时回'未开通'", async () => {
    let enrolled = true;
    const directory: IdentityDirectory = {
      lookup: () => Promise.resolve(enrolled ? { subjectId: "U-1001", groups: [] } : null),
    };
    const context = setup(directory);
    context.agent.next = { kind: "confirm", pending: WRITE, text: "确认", toolCalls: 1 };
    await context.bot.dispatch(text("zhangsan", "记一条"));
    enrolled = false;
    await context.bot.dispatch(click("zhangsan", "pc_task1", CARD_KEY_CONFIRM));
    expect(context.agent.executions).toHaveLength(0);
    expect(context.messenger.texts.at(-1)?.text).toBe(TEXT_NOT_ENROLLED);
  });

  it("卡片发送失败：告诉员工失败了", async () => {
    const context = setup();
    context.messenger.failCards = true;
    context.agent.next = { kind: "confirm", pending: WRITE, text: "确认", toolCalls: 1 };
    await context.bot.dispatch(text("zhangsan", "记一条"));
    expect(context.messenger.texts.at(-1)?.text).toBe(TEXT_INTERNAL);
  });
});

describe("ConfirmationStore", () => {
  const entry = (taskId: string) =>
    ({ taskId, platform: "wecom", platformUserId: "zhangsan", subjectId: "U-1001", write: WRITE }) as const;

  it("满了拒绝新的，不挤掉未过期的", () => {
    const store = new ConfirmationStore({ maxEntries: 2 });
    store.add(entry("a"), 0);
    store.add(entry("b"), 0);
    expect(() => store.add(entry("c"), 0)).toThrow(/太多/);
    expect(store.claim("a", { platform: "wecom", platformUserId: "zhangsan" }, 1).ok).toBe(true);
  });

  it("过期的会被清理，腾出位置", () => {
    const store = new ConfirmationStore({ maxEntries: 1, ttlMs: 100 });
    store.add(entry("a"), 0);
    store.add(entry("b"), 100);
    expect(store.size).toBe(1);
  });

  it("task_id 重复：拒绝", () => {
    const store = new ConfirmationStore();
    store.add(entry("a"), 0);
    expect(() => store.add(entry("a"), 0)).toThrow(/重复/);
  });
});

describe("describeOutcome", () => {
  it("成功带结果、失败带错误码与原因", () => {
    expect(describeOutcome("t", { status: "succeeded", text: '{"status":"succeeded","result":{"a":1}}' })).toBe(
      '已执行完成（t）。\n结果：{"a":1}',
    );
    expect(
      describeOutcome("t", {
        status: "failed",
        errorCode: "VERSION_CONFLICT",
        text: '{"status":"failed","error":{"code":"VERSION_CONFLICT","message":"客户记录已被修改"}}',
      }),
    ).toBe("执行失败（VERSION_CONFLICT）：客户记录已被修改");
  });
});

describe("R10-02：受限结果不经过模型，直接发给员工", () => {
  it("先发受限结果，再发模型的回答", async () => {
    const { bot, agent, messenger } = setup();
    agent.next = {
      kind: "answer",
      text: "结果已经单独发给你了。",
      toolCalls: 1,
      withheld: [{ toolName: "hr_salary_search", text: JSON.stringify({ status: "succeeded", result: { salary: 12345 } }) }],
    };
    await bot.dispatch(text("zhangsan", "查工资"));
    expect(messenger.texts).toHaveLength(2);
    expect(messenger.texts[0]?.text.startsWith(WITHHELD_PREFIX)).toBe(true);
    expect(messenger.texts[0]?.text).toContain("12345");
    expect(messenger.texts[1]?.text).toBe("结果已经单独发给你了。");
  });

  it("过长的受限结果最多拆成 5 条，最后一条注明被截断", async () => {
    const { bot, agent, messenger } = setup();
    agent.next = {
      kind: "answer",
      text: "好的",
      toolCalls: 1,
      withheld: [{ toolName: "t", text: JSON.stringify({ status: "succeeded", result: "汉".repeat(5000) }) }],
    };
    await bot.dispatch(text("zhangsan", "查"));
    const withheld = messenger.texts.filter((item) => item.text !== "好的");
    expect(withheld).toHaveLength(5);
    for (const item of withheld) {
      expect(Buffer.byteLength(item.text, "utf8")).toBeLessThanOrEqual(2048);
    }
    expect(withheld.at(-1)?.text).toContain("结果过长");
  });

  it("chunkUtf8：按字节切块，不切断汉字", () => {
    const chunks = chunkUtf8("汉字".repeat(100), 10);
    expect(chunks.every((chunk) => Buffer.byteLength(chunk, "utf8") <= 10)).toBe(true);
    expect(chunks.join("")).toBe("汉字".repeat(100));
  });
});
