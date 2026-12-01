/**
 * MCP 服务的 HTTP 层。
 *
 * 有四件事只能在**这一层**做，SDK 的 request handler 里做不到：
 *
 * 1. **请求目标解析的兜底。** `new URL("//[", "http://localhost")` 会抛
 *    `ERR_INVALID_URL`，而 llhttp 允许 `[` 出现在请求目标里。原来这行在 async handler
 *    的最外层、返回值被 `void` 丢掉，于是一条未认证的畸形请求就能让进程退出（B5-1）。
 *
 * 2. **认证前置检查。** 所有 `/mcp` 请求（POST/GET/DELETE）先过当前认证模式的
 *    precheck 再进协议层（D-33）：obot 模式验网关密钥，Bearer 类模式验令牌。
 *    否则未认证方可以拿到全部工具的 schema，也能开长连接占资源。
 *
 * 3. **重复头检测。** Node 的 `IncomingMessage.headers` 会把同名的重复头用 `", "`
 *    拼成一个字符串，而 SDK 传给 handler 的是 `Object.fromEntries(req.headers)`——
 *    合并已经发生。要发现重复，只能回到 `req.rawHeaders`。
 *
 * 4. **`__proto__` 键检测。** SDK 的协议层用 zod 的 `z.record` 装配 `arguments`，
 *    普通对象上 `obj["__proto__"] = v` 不会形成自有键：键要么丢失、要么替换原型。
 *    两种结果都是悄悄改写调用方的请求，所以在这里直接拒绝。
 *
 * 对应 poc-python-final:poc/src/portico_poc/mcp_adapter/server.py 的 FastMCP 传输层；Python 那边
 * 由 Starlette 解析请求，没有前两个问题（但也没有等价的处理，属 R-21 的同类风险）。
 */
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";

import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

import type { PorticoMcpApp } from "./server.ts";
import { WATCHED_HEADERS } from "../integrations/obot.ts";
import { buildMcpServer } from "./server.ts";

/** 请求体上限：MCP 的 JSON-RPC 消息都很小，超过这个数一定是异常。 */
export const MAX_BODY_BYTES = 1_000_000;

export const MCP_PATH = "/mcp";

/**
 * 从 rawHeaders 里找出出现多次的受关注头（大小写不敏感）。
 *
 * 只看参与信任判定的头。缺省是 obot 模式那几个；其他模式由认证器给出
 * （`Authenticator.watchedHeaders`，例如 Bearer 模式的 authorization）。
 */
export function findDuplicateHeaders(
  rawHeaders: readonly string[],
  watchedHeaders: readonly string[] = WATCHED_HEADERS,
): string[] {
  const watched = new Set<string>(watchedHeaders.map((name) => name.toLowerCase()));
  const seen = new Map<string, number>();
  // rawHeaders 是 [name, value, name, value, ...]
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    const name = (rawHeaders[index] ?? "").toLowerCase();
    if (!watched.has(name)) {
      continue;
    }
    seen.set(name, (seen.get(name) ?? 0) + 1);
  }
  return [...seen.entries()]
    .filter(([, count]) => count > 1)
    .map(([name]) => name)
    .sort();
}

/**
 * 从 rawHeaders 里取一个头（大小写不敏感，只取第一个，不支持数组值）。
 *
 * 走 rawHeaders 而不是 `req.headers`：后者已经被 Node 合并过，重复头无从判断。
 * 这里只用于密钥校验；归属头仍由 SDK 从 `requestInfo.headers` 交给上层。
 */
function firstRawHeader(rawHeaders: readonly string[], name: string): string {
  const lower = name.toLowerCase();
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    if ((rawHeaders[index] ?? "").toLowerCase() === lower) {
      return rawHeaders[index + 1] ?? "";
    }
  }
  return "";
}

/** 解析 JSON，并在任意层级出现自有 `__proto__` 键时抛错。 */
export function parseJsonStrict(text: string): unknown {
  return JSON.parse(text, (key: string, value: unknown) => {
    if (key === "__proto__") {
      throw new SyntaxError("请求体包含 __proto__ 键，已拒绝");
    }
    return value;
  });
}

interface JsonRpcError {
  readonly jsonrpc: "2.0";
  readonly error: { readonly code: number; readonly message: string };
  readonly id: null;
}

function sendJsonRpcError(res: ServerResponse, status: number, code: number, message: string): void {
  const body: JsonRpcError = { jsonrpc: "2.0", error: { code, message }, id: null };
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    total += buffer.length;
    if (total > MAX_BODY_BYTES) {
      throw new SyntaxError(`请求体超过 ${String(MAX_BODY_BYTES)} 字节上限`);
    }
    chunks.push(buffer);
  }
  // 头是 latin1 解码的（与 Starlette 一致），body 是 UTF-8 JSON
  return Buffer.concat(chunks).toString("utf8");
}

export type Logger = (line: string) => void;

/**
 * 结构化日志的一行。
 *
 * 只有四个字段，且**绝不含头值、密钥或请求体**：这些东西一旦进日志，
 * 就会顺着日志采集系统扩散到比密钥本身更广的可见范围。
 */
export interface McpLogEvent {
  readonly event: string;
  readonly reason: string;
  readonly trace: string;
  readonly path: string;
}

let traceCounter = 0;

/** 生成一个短追踪号。不用 UUID：日志里只为把同一请求的多行串起来。 */
function nextTrace(): string {
  traceCounter = (traceCounter + 1) % 1_000_000;
  return `mcp_${Date.now().toString(36)}_${traceCounter.toString(36)}`;
}

/**
 * 默认 logger：写 **stderr**，不写 stdout。
 *
 * 现在只有 HTTP 传输，写 stdout 看不出问题；一旦加 stdio 传输，stdout 就是
 * 协议通道，任何非 JSON-RPC 的字节都会破坏协议。现在就挪到 stderr。
 */
export const stderrLogger: Logger = (line: string): void => {
  console.error(line);
};

/**
 * 把事件写成一行 JSON。
 *
 * logger 是调用方注入的，可能抛错（写日志失败、磁盘满、上游 logger 有 bug）。
 * 这里必须吞掉：否则异常会顺着 handleRequest → 外层 .catch 走，把一次成功的
 * 请求变成 500；外层 .catch 里又会调 logger，再抛一次就变成未处理拒绝——
 * 与 B5-1 同一类故障。日志永远不能拖垮请求。
 */
export function logMcpEvent(log: Logger, event: McpLogEvent): void {
  try {
    log(JSON.stringify(event));
  } catch {
    // 有意吞掉：见上
  }
}

export interface McpHttpServerOptions {
  readonly app: PorticoMcpApp;
  readonly logger?: Logger;
}

/** 默认不打日志：日志往哪写由调用方决定。 */
function silentLogger(): void {
  // 有意为空
}

/**
 * 建一个只服务 MCP 的 HTTP 服务器。每个请求建一个 Server + Transport：
 * 无状态，归属逐请求解析，不按会话缓存 actor（⑧）。
 */
export function createMcpHttpServer(options: McpHttpServerOptions): Server {
  const { app } = options;
  const log = options.logger ?? silentLogger;

  return createServer((req, res) => {
    // B5-1：必须接 catch。handleRequest 是 async，任何漏网的抛错都会变成
    // unhandledRejection，Node 默认策略是直接终止进程——一条请求即可打掉服务。
    handleRequest(app, req, res, log).catch((error: unknown) => {
      const trace = nextTrace();
      logMcpEvent(log, {
        event: "mcp.请求失败",
        reason: error instanceof Error ? error.name : "unknown",
        trace,
        path: safePath(req.url),
      });
      if (!res.headersSent) {
        sendJsonRpcError(res, 500, -32_603, "内部错误");
      } else {
        // 头已发出：只能结束连接，交给客户端处理截断
        res.end();
      }
    });
  });
}

/** 取路径用于日志：解析失败时也不要再抛。 */
function safePath(url: string | undefined): string {
  if (url === undefined) {
    return "/";
  }
  const questionMark = url.indexOf("?");
  return questionMark === -1 ? url.slice(0, 64) : url.slice(0, questionMark).slice(0, 64);
}

async function handleRequest(
  app: PorticoMcpApp,
  req: IncomingMessage,
  res: ServerResponse,
  log: Logger,
): Promise<void> {
  const trace = nextTrace();

  // B5-1：畸形请求目标（例如 `//[`）会让 new URL 抛 ERR_INVALID_URL。
  // 解析失败就是坏请求，回 400——不能让它冒泡成未处理拒绝。
  let url: URL;
  try {
    url = new URL(req.url ?? "/", "http://localhost");
  } catch {
    logMcpEvent(log, { event: "mcp.拒绝", reason: "invalid_request_target", trace, path: "/" });
    sendJsonRpcError(res, 400, -32_600, "请求目标无法解析");
    return;
  }

  if (url.pathname !== MCP_PATH) {
    logMcpEvent(log, {
      event: "mcp.拒绝",
      reason: "not_found",
      trace,
      path: url.pathname.slice(0, 64),
    });
    sendJsonRpcError(res, 404, -32_001, "Not Found");
    return;
  }

  // D-33：所有 /mcp 请求（POST/GET/DELETE）都先过当前认证模式的前置检查。
  // 在重复头检测之前做：未认证方不该知道"你的头重复了"这种细节。
  const authenticator = app.authenticator;
  const check = await authenticator.precheck((name) => firstRawHeader(req.rawHeaders, name));
  if (!check.ok) {
    logMcpEvent(log, {
      event: "mcp.拒绝",
      reason: check.reason,
      trace,
      path: url.pathname,
    });
    if (check.challenge !== undefined) {
      res.setHeader("www-authenticate", check.challenge);
    }
    sendJsonRpcError(res, 401, -32_601, check.message);
    return;
  }

  const duplicates = findDuplicateHeaders(req.rawHeaders, authenticator.watchedHeaders);
  if (duplicates.length > 0) {
    // 重复的归属头无法判断哪个是真的，一律拒，不做"取第一个"的猜测。
    // 只报头名，不报头值。
    logMcpEvent(log, {
      event: "mcp.拒绝",
      reason: `duplicate_header:${duplicates.join(",")}`,
      trace,
      path: url.pathname,
    });
    sendJsonRpcError(res, 400, -32_600, `重复的请求头：${duplicates.join(", ")}`);
    return;
  }

  let body: unknown;
  if (req.method === "POST") {
    try {
      const text = await readBody(req);
      body = parseJsonStrict(text);
    } catch (error) {
      // 只记错误类别，不记请求体内容：请求体里可能有业务数据
      logMcpEvent(log, {
        event: "mcp.拒绝",
        reason: error instanceof SyntaxError ? "bad_body" : "body_read_failed",
        trace,
        path: url.pathname,
      });
      sendJsonRpcError(res, 400, -32_700, error instanceof Error ? error.message : "请求体无法解析");
      return;
    }
  }

  // 把 logger 与本次请求的 trace 带进工具层：runTool 的内部错误要能记一行，
  // 且与 HTTP 层的行用同一个 trace 串起来。
  const server = buildMcpServer(app, { logger: log, trace });
  // 无状态：不生成会话 ID。exactOptionalPropertyTypes 下不能显式传 undefined。
  const transport = new StreamableHTTPServerTransport({});

  res.on("close", () => {
    // 关闭失败连日志一起忽略：连接已经走了，再抛只会变成未处理拒绝
    transport.close().catch((error: unknown) => {
      logMcpEvent(log, {
        event: "mcp.关闭失败",
        reason: error instanceof Error ? error.name : "unknown",
        trace,
        path: url.pathname,
      });
    });
    server.close().catch((error: unknown) => {
      logMcpEvent(log, {
        event: "mcp.关闭失败",
        reason: error instanceof Error ? error.name : "unknown",
        trace,
        path: url.pathname,
      });
    });
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
    logMcpEvent(log, {
      event: "mcp.完成",
      reason: req.method ?? "unknown",
      trace,
      path: url.pathname,
    });
  } catch (error) {
    logMcpEvent(log, {
      event: "mcp.请求失败",
      reason: error instanceof Error ? error.name : "unknown",
      trace,
      path: url.pathname,
    });
    if (!res.headersSent) {
      sendJsonRpcError(res, 500, -32_603, "内部错误");
    } else {
      res.end();
    }
  }
}

/** 启动并等待监听完成。返回真实的端口（传 0 时由系统分配，便于测试）。 */
export async function listen(
  server: Server,
  host: string,
  port: number,
): Promise<{ host: string; port: number }> {
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    return { host, port };
  }
  return { host: address.address, port: address.port };
}
