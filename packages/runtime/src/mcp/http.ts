/**
 * MCP 服务的 HTTP 层。
 *
 * 有两件事只能在**这一层**做，SDK 的 request handler 里做不到：
 *
 * 1. **重复头检测。** Node 的 `IncomingMessage.headers` 会把同名的重复头用 `", "`
 *    拼成一个字符串，而 SDK 传给 handler 的是 `Object.fromEntries(req.headers)`——
 *    合并已经发生。攻击者只要发两个 `X-Obot-User-Id`，就能让"网关合并后的值"
 *    与实际值不同。要发现重复，只能回到 `req.rawHeaders`。
 *
 * 2. **`__proto__` 键检测。** SDK 的协议层用
 *    `CallToolRequestSchema.parse()` 解析请求，其中 `arguments` 是
 *    `z.record(z.string(), z.unknown())`；zod 用普通对象装配结果，
 *    `obj["__proto__"] = value` 会走 setter，这个键**在到达 handler 之前就被静默丢掉**。
 *    静默丢键等于悄悄改写了调用方的请求，所以在这里直接拒绝。
 *
 * 对应 poc/src/portico_poc/mcp_adapter/server.py 的 FastMCP 传输层；Python 那边
 * 由 Starlette 解析请求，没有这两个问题（但它也没有等价的处理，属 R-21 的同类风险）。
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

/** 只看这几类头的重复情况：它们是信任判定用到的输入。 */
const WATCHED = new Set<string>(WATCHED_HEADERS.map((name) => name.toLowerCase()));

/** 从 rawHeaders 里找出出现多次的受关注头（大小写不敏感）。 */
export function findDuplicateHeaders(rawHeaders: readonly string[]): string[] {
  const seen = new Map<string, number>();
  // rawHeaders 是 [name, value, name, value, ...]
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    const name = (rawHeaders[index] ?? "").toLowerCase();
    if (!WATCHED.has(name)) {
      continue;
    }
    seen.set(name, (seen.get(name) ?? 0) + 1);
  }
  return [...seen.entries()]
    .filter(([, count]) => count > 1)
    .map(([name]) => name)
    .sort();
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

export interface McpHttpServerOptions {
  readonly app: PorticoMcpApp;
  readonly logger?: (message: string) => void;
}

/** 默认不打印任何东西：日志由调用方决定往哪写。 */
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
    void handleRequest(app, req, res, log);
  });
}

async function handleRequest(
  app: PorticoMcpApp,
  req: IncomingMessage,
  res: ServerResponse,
  log: (message: string) => void,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname !== MCP_PATH) {
    sendJsonRpcError(res, 404, -32_001, "Not Found");
    return;
  }

  const duplicates = findDuplicateHeaders(req.rawHeaders);
  if (duplicates.length > 0) {
    // 重复的归属头无法判断哪个是真的，一律拒，不做"取第一个"的猜测
    sendJsonRpcError(res, 400, -32_600, `重复的请求头：${duplicates.join(", ")}`);
    return;
  }

  let body: unknown;
  if (req.method === "POST") {
    try {
      const text = await readBody(req);
      body = parseJsonStrict(text);
    } catch (error) {
      sendJsonRpcError(res, 400, -32_700, error instanceof Error ? error.message : "请求体无法解析");
      return;
    }
  }

  const server = buildMcpServer(app);
  // 无状态：不生成会话 ID。exactOptionalPropertyTypes 下不能显式传 undefined，
  // 直接给一个"每次都返回 undefined"的生成器会违反类型，所以用一个空对象构造。
  const transport = new StreamableHTTPServerTransport({});

  res.on("close", () => {
    void transport.close();
    void server.close();
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (error) {
    log(`MCP 请求处理失败：${error instanceof Error ? error.message : String(error)}`);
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
