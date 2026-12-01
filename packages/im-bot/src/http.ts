/**
 * 机器人服务的 HTTP 入口（企业微信回调）。
 *
 *   GET  {path}   URL 验证：验签、解密 echostr，原样返回明文
 *   POST {path}   消息与事件：验签、防重放、解密；**先回 200 空串**，再在后台处理
 *   GET  /healthz 存活检查
 *
 * 企业微信要求 5 秒内应答，否则重推；大模型一轮可能要几十秒，所以不能同步处理。
 * 结果通过主动发消息接口推给员工。
 *
 * 所有校验失败对外都是同一个 403、同一句话，原因只写日志（不给探测者区分的机会）。
 */
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";

import type { BotService } from "./bot.ts";
import { ReplayCache, WecomCallbackError, handleMessage, handleUrlVerification } from "./wecom/callback.ts";
import type { CallbackQuery, InboundEvent, WecomCallbackConfig } from "./wecom/callback.ts";
import { MAX_XML_LENGTH } from "./wecom/xml.ts";

export const DEFAULT_CALLBACK_PATH = "/wecom/callback";
export const MAX_CALLBACK_BODY_BYTES = MAX_XML_LENGTH;

export interface BotHttpOptions {
  readonly wecom: WecomCallbackConfig;
  readonly bot: Pick<BotService, "dispatch">;
  readonly path?: string;
  readonly replay?: ReplayCache;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

export interface BotHttpServer {
  readonly server: Server;
  /** 等所有后台任务结束。关机前调用。 */
  drain(): Promise<void>;
}

class BodyTooLarge extends Error {}

function readBody(request: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    // 超限后继续读完但丢弃：直接断开连接会让对方拿不到 413（请求总时长受 requestTimeout 约束）
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= limit) {
        chunks.push(chunk);
      }
    });
    request.on("end", () => {
      if (size > limit) {
        reject(new BodyTooLarge());
        return;
      }
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    request.on("error", reject);
  });
}

function send(response: ServerResponse, status: number, body: string): void {
  response.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(body);
}

/** 查询参数：每个只允许出现一次，重复即拒绝（防止验签用的和解析用的不是同一个值）。 */
function parseQuery(url: URL): CallbackQuery | null {
  const query: Record<string, string> = {};
  for (const name of ["msg_signature", "timestamp", "nonce", "echostr"] as const) {
    const values = url.searchParams.getAll(name);
    if (values.length > 1) {
      return null;
    }
    const [value] = values;
    if (value !== undefined) {
      query[name] = value;
    }
  }
  return query;
}

export function createBotHttpServer(options: BotHttpOptions): BotHttpServer {
  const path = options.path ?? DEFAULT_CALLBACK_PATH;
  const replay = options.replay ?? new ReplayCache();
  const now = options.now ?? Date.now;
  const log = options.log ?? ((): void => undefined);
  const inFlight = new Set<Promise<void>>();

  const emit = (event: Record<string, unknown>): void => {
    try {
      log(JSON.stringify(event));
    } catch {
      // 忽略
    }
  };

  const reject = (response: ServerResponse, reason: string): void => {
    emit({ event: "http.rejected", reason });
    send(response, 403, "forbidden");
  };

  const background = (event: InboundEvent): void => {
    const task = options.bot.dispatch(event).finally(() => {
      inFlight.delete(task);
    });
    inFlight.add(task);
  };

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    let url: URL;
    try {
      url = new URL(request.url ?? "/", "http://bot.invalid");
    } catch {
      send(response, 400, "bad request");
      return;
    }

    if (url.pathname === "/healthz" && request.method === "GET") {
      send(response, 200, "ok");
      return;
    }
    if (url.pathname !== path) {
      send(response, 404, "not found");
      return;
    }
    const query = parseQuery(url);
    if (query === null) {
      reject(response, "duplicate_param");
      return;
    }

    if (request.method === "GET") {
      try {
        send(response, 200, handleUrlVerification(options.wecom, query, now()));
        emit({ event: "http.url_verified" });
      } catch (error) {
        reject(response, error instanceof WecomCallbackError ? error.reason : "internal");
      }
      return;
    }

    if (request.method !== "POST") {
      response.setHeader("allow", "GET, POST");
      send(response, 405, "method not allowed");
      return;
    }

    const declared = Number(request.headers["content-length"] ?? "0");
    if (Number.isFinite(declared) && declared > MAX_CALLBACK_BODY_BYTES) {
      emit({ event: "http.rejected", reason: "body_too_large" });
      response.setHeader("connection", "close");
      send(response, 413, "payload too large");
      request.resume();
      return;
    }

    let body: string;
    try {
      body = await readBody(request, MAX_CALLBACK_BODY_BYTES);
    } catch (error) {
      if (error instanceof BodyTooLarge) {
        emit({ event: "http.rejected", reason: "body_too_large" });
        send(response, 413, "payload too large");
      }
      return;
    }

    let event: InboundEvent;
    try {
      event = handleMessage(options.wecom, query, body, { nowMs: now(), replay });
    } catch (error) {
      reject(response, error instanceof WecomCallbackError ? error.reason : "internal");
      return;
    }
    // 空串表示"收到、不被动回复"
    send(response, 200, "");
    background(event);
  };

  const server = createServer((request, response) => {
    handle(request, response).catch(() => {
      if (!response.headersSent) {
        send(response, 500, "internal error");
      }
    });
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 10_000;

  return {
    server,
    drain: async (): Promise<void> => {
      await Promise.allSettled([...inFlight]);
    },
  };
}
