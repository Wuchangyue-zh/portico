/**
 * HTTP 入口：用真实的 HTTP 请求和按企业微信方案加密、签名的报文测试。
 */
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import {
  ReplayCache,
  computeSignature,
  createBotHttpServer,
  decodeAesKey,
  encryptMessage,
  type BotHttpServer,
  type InboundEvent,
  type WecomCallbackConfig,
} from "../src/index.ts";

const CORP_ID = "wwcorp0000000001";
const AGENT_ID = "1000002";
/** 回调签名用的 Token（测试专用）。 */
const CB = "QDG6eK";
const KEY = decodeAesKey("jWmYm7qr5nMoAUwZRjGtBxmz3KA1tkAj3ykkR6q2B2C");
const CONFIG: WecomCallbackConfig = { corpId: CORP_ID, agentId: AGENT_ID, callbackToken: CB, aesKey: KEY };

const servers: BotHttpServer[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const item = servers.pop();
    if (item !== undefined) {
      await new Promise<void>((resolve) => {
        item.server.close(() => {
          resolve();
        });
      });
    }
  }
});

interface Started {
  readonly base: string;
  readonly events: InboundEvent[];
  readonly logs: string[];
  readonly http: BotHttpServer;
}

async function start(dispatch?: (event: InboundEvent) => Promise<void>): Promise<Started> {
  const events: InboundEvent[] = [];
  const logs: string[] = [];
  const http = createBotHttpServer({
    wecom: CONFIG,
    bot: {
      dispatch:
        dispatch ??
        ((event: InboundEvent): Promise<void> => {
          events.push(event);
          return Promise.resolve();
        }),
    },
    replay: new ReplayCache(),
    log: (line) => logs.push(line),
  });
  servers.push(http);
  http.server.listen(0, "127.0.0.1");
  await once(http.server, "listening");
  const { port } = http.server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${String(port)}`, events, logs, http };
}

function nowSeconds(): string {
  return String(Math.floor(Date.now() / 1000));
}

function signedQuery(payload: string, extra: Record<string, string> = {}): string {
  const timestamp = nowSeconds();
  const nonce = randomBytes(8).toString("hex");
  const signature = computeSignature(CB, timestamp, nonce, payload);
  return new URLSearchParams({ msg_signature: signature, timestamp, nonce, ...extra }).toString();
}

function innerText(content: string, fromUser = "zhangsan", msgId = "7001"): string {
  return (
    `<xml><ToUserName><![CDATA[${CORP_ID}]]></ToUserName><FromUserName><![CDATA[${fromUser}]]></FromUserName>` +
    `<CreateTime>${nowSeconds()}</CreateTime><MsgType><![CDATA[text]]></MsgType>` +
    `<Content><![CDATA[${content}]]></Content><MsgId>${msgId}</MsgId><AgentID>${AGENT_ID}</AgentID></xml>`
  );
}

function envelope(inner: string): { body: string; query: string } {
  const encrypted = encryptMessage(KEY, inner, CORP_ID);
  return {
    body: `<xml><ToUserName><![CDATA[${CORP_ID}]]></ToUserName><Encrypt><![CDATA[${encrypted}]]></Encrypt><AgentID><![CDATA[${AGENT_ID}]]></AgentID></xml>`,
    query: signedQuery(encrypted),
  };
}

async function settle(http: BotHttpServer): Promise<void> {
  await http.drain();
}

describe("bot HTTP：URL 验证", () => {
  it("签名正确：返回解密后的 echostr 明文", async () => {
    const { base } = await start();
    const echostr = encryptMessage(KEY, "1616140317555161061", CORP_ID);
    const response = await fetch(`${base}/wecom/callback?${signedQuery(echostr, { echostr })}`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("1616140317555161061");
  });

  it("签名错误：403，统一的拒绝", async () => {
    const { base, logs } = await start();
    const echostr = encryptMessage(KEY, "123", CORP_ID);
    const query = new URLSearchParams({ msg_signature: "0".repeat(40), timestamp: nowSeconds(), nonce: "abc", echostr });
    const response = await fetch(`${base}/wecom/callback?${query.toString()}`);
    expect(response.status).toBe(403);
    expect(await response.text()).toBe("forbidden");
    expect(logs.join("\n")).toContain("bad_signature");
  });

  it("参数重复：拒绝", async () => {
    const { base } = await start();
    const echostr = encryptMessage(KEY, "123", CORP_ID);
    const response = await fetch(`${base}/wecom/callback?${signedQuery(echostr, { echostr })}&nonce=x`);
    expect(response.status).toBe(403);
  });
});

describe("bot HTTP：消息", () => {
  it("合法消息：立刻回 200 空串，事件交给后台处理", async () => {
    const { base, events, http } = await start();
    const { body, query } = envelope(innerText("查一下 11 月华南的订单"));
    const response = await fetch(`${base}/wecom/callback?${query}`, { method: "POST", body });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
    await settle(http);
    expect(events).toEqual([
      expect.objectContaining({ kind: "text", fromUser: "zhangsan", content: "查一下 11 月华南的订单" }),
    ]);
  });

  it("后台处理慢：不影响应答速度", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { base, http } = await start(() => gate);
    const { body, query } = envelope(innerText("慢查询"));
    const response = await fetch(`${base}/wecom/callback?${query}`, { method: "POST", body });
    expect(response.status).toBe(200);
    release();
    await settle(http);
  });

  it("同一请求重放：第二次 403，不再派发", async () => {
    const { base, events, http } = await start();
    const { body, query } = envelope(innerText("查订单"));
    expect((await fetch(`${base}/wecom/callback?${query}`, { method: "POST", body })).status).toBe(200);
    expect((await fetch(`${base}/wecom/callback?${query}`, { method: "POST", body })).status).toBe(403);
    await settle(http);
    expect(events).toHaveLength(1);
  });

  it("篡改密文：403，不派发", async () => {
    const { base, events } = await start();
    const { body, query } = envelope(innerText("查订单"));
    const tampered = body.replace(/<Encrypt><!\[CDATA\[(.)/, (_match, first: string) => {
      return `<Encrypt><![CDATA[${first === "A" ? "B" : "A"}`;
    });
    const response = await fetch(`${base}/wecom/callback?${query}`, { method: "POST", body: tampered });
    expect(response.status).toBe(403);
    expect(events).toHaveLength(0);
  });

  it("报文过大：413", async () => {
    const { base } = await start();
    const response = await fetch(`${base}/wecom/callback?${signedQuery("x")}`, {
      method: "POST",
      body: "x".repeat(64 * 1024 + 1),
    });
    expect(response.status).toBe(413);
  });

  it("其他路径 404、其他方法 405、健康检查 200", async () => {
    const { base } = await start();
    expect((await fetch(`${base}/other`)).status).toBe(404);
    expect((await fetch(`${base}/wecom/callback`, { method: "PUT", body: "x" })).status).toBe(405);
    const health = await fetch(`${base}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.text()).toBe("ok");
  });

  it("日志里没有消息内容与发送人", async () => {
    const { base, logs, http } = await start();
    const { body, query } = envelope(innerText("机密问题内容", "zhangsan"));
    await fetch(`${base}/wecom/callback?${query}`, { method: "POST", body });
    await fetch(`${base}/wecom/callback?${query}`, { method: "POST", body });
    await settle(http);
    const joined = logs.join("\n");
    expect(joined).not.toContain("机密问题内容");
    expect(joined).not.toContain("zhangsan");
  });
});
