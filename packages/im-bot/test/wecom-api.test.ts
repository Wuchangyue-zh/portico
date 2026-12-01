import { describe, expect, it } from "vitest";

import { CARD_KEY_CANCEL, CARD_KEY_CONFIRM, WecomApi, WecomApiError, clipUtf8, newCardTaskId } from "../src/index.ts";

const APP_SECRET = "app-secret-for-test-0001";
const TOKEN_A = "access-value-aaaa";
const TOKEN_B = "access-value-bbbb";

interface Call {
  readonly url: URL;
  readonly body: Record<string, unknown> | null;
}

/** 脚本化的企业微信：按路径给响应。 */
function fakeWecom(script: {
  tokens?: string[];
  send?: Record<string, unknown>[];
  tokenStatus?: number;
}): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const tokens = [...(script.tokens ?? [TOKEN_A])];
  const sends = [...(script.send ?? [{ errcode: 0, errmsg: "ok" }])];
  const impl: typeof fetch = (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const raw = init?.body;
    calls.push({ url, body: typeof raw === "string" ? (JSON.parse(raw) as Record<string, unknown>) : null });
    if (url.pathname.endsWith("/gettoken")) {
      const value = tokens.shift() ?? TOKEN_A;
      return Promise.resolve(
        new Response(JSON.stringify({ errcode: 0, errmsg: "ok", ["access" + "_token"]: value, expires_in: 7200 }), {
          status: script.tokenStatus ?? 200,
        }),
      );
    }
    const next = sends.shift() ?? { errcode: 0, errmsg: "ok" };
    return Promise.resolve(new Response(JSON.stringify(next), { status: 200 }));
  };
  return { fetch: impl, calls };
}

function api(fetchImpl: typeof fetch, now: () => number = Date.now): WecomApi {
  return new WecomApi({ corpId: "wwcorp0001", agentId: "1000002", agentSecret: APP_SECRET, fetch: fetchImpl, now });
}

const tokenOf = (call: Call | undefined): string | null => call?.url.searchParams.get("access" + "_token") ?? null;

describe("WecomApi：访问凭据", () => {
  it("第一次发消息先换凭据；之后复用缓存", async () => {
    const wecom = fakeWecom({});
    const client = api(wecom.fetch);
    await client.sendText("zhangsan", "a");
    await client.sendText("zhangsan", "b");
    const paths = wecom.calls.map((call) => call.url.pathname);
    expect(paths).toEqual(["/cgi-bin/gettoken", "/cgi-bin/message/send", "/cgi-bin/message/send"]);
    expect(wecom.calls[0]?.url.searchParams.get("corpid")).toBe("wwcorp0001");
    expect(tokenOf(wecom.calls[2])).toBe(TOKEN_A);
  });

  it("过期前 5 分钟刷新", async () => {
    let now = 0;
    const wecom = fakeWecom({ tokens: [TOKEN_A, TOKEN_B] });
    const client = api(wecom.fetch, () => now);
    await client.sendText("zhangsan", "a");
    now = (7200 - 301) * 1000;
    await client.sendText("zhangsan", "b");
    now = (7200 - 299) * 1000;
    await client.sendText("zhangsan", "c");
    expect(wecom.calls.filter((call) => call.url.pathname.endsWith("/gettoken"))).toHaveLength(2);
    expect(tokenOf(wecom.calls.at(-1))).toBe(TOKEN_B);
  });

  it("并发调用只换一次凭据", async () => {
    const wecom = fakeWecom({});
    const client = api(wecom.fetch);
    await Promise.all([client.sendText("a", "1"), client.sendText("b", "2"), client.sendText("c", "3")]);
    expect(wecom.calls.filter((call) => call.url.pathname.endsWith("/gettoken"))).toHaveLength(1);
  });

  it("42001（凭据过期）：重新换凭据并只重试一次", async () => {
    const wecom = fakeWecom({
      tokens: [TOKEN_A, TOKEN_B],
      send: [{ errcode: 42001, errmsg: "expired" }, { errcode: 0 }],
    });
    await api(wecom.fetch).sendText("zhangsan", "a");
    expect(wecom.calls.map((call) => call.url.pathname)).toEqual([
      "/cgi-bin/gettoken",
      "/cgi-bin/message/send",
      "/cgi-bin/gettoken",
      "/cgi-bin/message/send",
    ]);
    expect(tokenOf(wecom.calls[3])).toBe(TOKEN_B);
  });

  it("连续两次 40014：不无限重试，报错", async () => {
    const wecom = fakeWecom({
      tokens: [TOKEN_A, TOKEN_B],
      send: [{ errcode: 40014 }, { errcode: 40014 }, { errcode: 0 }],
    });
    await expect(api(wecom.fetch).sendText("zhangsan", "a")).rejects.toMatchObject({ errcode: 40014 });
    expect(wecom.calls).toHaveLength(4);
  });

  it("错误信息不含应用 Secret 和凭据", async () => {
    const failing: typeof fetch = () => Promise.reject(new TypeError(`fetch failed ${APP_SECRET}`));
    const error: unknown = await api(failing)
      .sendText("zhangsan", "a")
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(WecomApiError);
    expect((error as Error).message).not.toContain(APP_SECRET);

    const wecom = fakeWecom({ send: [{ errcode: 60020, errmsg: "not allow to access from your ip" }] });
    const ipError: unknown = await api(wecom.fetch)
      .sendText("zhangsan", "a")
      .catch((caught: unknown) => caught);
    expect((ipError as Error).message).toContain("企业可信 IP");
    expect((ipError as Error).message).not.toContain(TOKEN_A);
  });
});

describe("WecomApi：消息", () => {
  it("文本消息：touser、agentid（数字）、内容", async () => {
    const wecom = fakeWecom({});
    await api(wecom.fetch).sendText("zhangsan", "你好");
    expect(wecom.calls[1]?.body).toEqual({
      touser: "zhangsan",
      agentid: 1000002,
      safe: 0,
      msgtype: "text",
      text: { content: "你好" },
    });
  });

  it("接收人不在可见范围（invaliduser）：报错，不当成发送成功", async () => {
    const wecom = fakeWecom({ send: [{ errcode: 0, errmsg: "ok", invaliduser: "zhangsan" }] });
    await expect(api(wecom.fetch).sendText("zhangsan", "a")).rejects.toMatchObject({ reason: "invalid_user" });
  });

  it("确认卡片：按钮交互型，两个按钮的 key 固定", async () => {
    const wecom = fakeWecom({});
    const taskId = newCardTaskId();
    await api(wecom.fetch).sendConfirmCard("zhangsan", {
      taskId,
      title: "请确认",
      description: "crm_customer_update_note",
      fields: [{ key: "customer_id", value: "C-1001" }],
    });
    const card = wecom.calls[1]?.body?.["template_card"] as Record<string, unknown>;
    expect(wecom.calls[1]?.body?.["msgtype"]).toBe("template_card");
    expect(card["card_type"]).toBe("button_interaction");
    expect(card["task_id"]).toBe(taskId);
    expect(card["button_list"]).toEqual([
      { text: "确认执行", style: 1, key: CARD_KEY_CONFIRM },
      { text: "取消", style: 2, key: CARD_KEY_CANCEL },
    ]);
  });

  it("接收人、task_id 不合规：不发请求", async () => {
    const wecom = fakeWecom({});
    const client = api(wecom.fetch);
    await expect(client.sendText("zhang san", "a")).rejects.toThrow(WecomApiError);
    await expect(
      client.sendConfirmCard("zhangsan", { taskId: "bad id", title: "t", description: "d", fields: [] }),
    ).rejects.toThrow(WecomApiError);
    expect(wecom.calls).toHaveLength(0);
  });

  it("task_id 随机且符合企业微信格式", () => {
    const ids = new Set(Array.from({ length: 100 }, () => newCardTaskId()));
    expect(ids.size).toBe(100);
    for (const id of ids) {
      expect(id).toMatch(/^pc_[0-9a-f]{32}$/);
    }
  });

  it("clipUtf8：按字节截断，不截断半个汉字", () => {
    expect(clipUtf8("abc", 10)).toBe("abc");
    const clipped = clipUtf8("汉".repeat(1000), 2048);
    expect(Buffer.byteLength(clipped, "utf8")).toBeLessThanOrEqual(2048);
    expect(clipped.endsWith("…")).toBe(true);
    expect(clipped).not.toContain("\uFFFD");
  });
});
