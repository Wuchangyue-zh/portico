/**
 * 机器人服务作为 MCP 客户端连接 Portico（认证设计 §10.1 第 4 步）。
 *
 * 每一轮对话开一个会话，带着这一轮的调用人断言；会话结束就关掉。身份只在断言里，
 * 工具参数里任何"代表谁"的字段 Portico 都不认（它们会被契约的 additionalProperties 拒掉）。
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { IDEMPOTENCY_KEY_PARAM } from "@portico/runtime";

export interface PorticoTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  /**
   * 是否有业务副作用。Portico 只给有副作用的能力注入幂等键（D-22），
   * 所以 schema 里有 idempotency_key 就是写操作。
   */
  readonly isWrite: boolean;
}

export interface ToolOutcome {
  readonly status: "succeeded" | "failed";
  /** Portico 返回的原始文本（JSON）。 */
  readonly text: string;
  readonly errorCode?: string;
  /**
   * 成功结果的数据密级（Portico 的 data_classification）。读不到或不认识时为 "restricted"：
   * 宁可少给模型看，也不能把受限数据送进模型上下文（第 10 轮复核 R10-02）。
   */
  readonly classification?: DataClassification;
}

export const DATA_CLASSIFICATIONS = ["public", "internal", "confidential", "restricted"] as const;
export type DataClassification = (typeof DATA_CLASSIFICATIONS)[number];

/** 能进大模型上下文的密级。restricted 不在里面。 */
export const MODEL_VISIBLE_CLASSIFICATIONS: ReadonlySet<DataClassification> = new Set([
  "public",
  "internal",
  "confidential",
]);

export interface PorticoSession {
  listTools(): Promise<PorticoTool[]>;
  callTool(
    name: string,
    args: Readonly<Record<string, unknown>>,
    options?: { readonly signal?: AbortSignal },
  ): Promise<ToolOutcome>;
  close(): Promise<void>;
}

export interface PorticoConnector {
  open(assertion: string): Promise<PorticoSession>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** 从 Portico 的工具结果文本里读出状态与错误码。读不出来按失败处理。 */
export function parseToolOutcome(text: string): ToolOutcome {
  let payload: Record<string, unknown> | null = null;
  try {
    payload = asRecord(JSON.parse(text));
  } catch {
    payload = null;
  }
  if (payload?.["status"] === "succeeded") {
    const raw = payload["data_classification"];
    const classification: DataClassification =
      typeof raw === "string" && (DATA_CLASSIFICATIONS as readonly string[]).includes(raw)
        ? (raw as DataClassification)
        : "restricted";
    return { status: "succeeded", text, classification };
  }
  const code = asRecord(payload?.["error"])?.["code"];
  return typeof code === "string" ? { status: "failed", text, errorCode: code } : { status: "failed", text };
}

function firstText(content: unknown): string {
  if (!Array.isArray(content)) {
    return "";
  }
  for (const item of content) {
    const part = asRecord(item);
    const text = part?.["text"];
    if (part?.["type"] === "text" && typeof text === "string") {
      return text;
    }
  }
  return "";
}

class McpPorticoSession implements PorticoSession {
  readonly #client: Client;

  constructor(client: Client) {
    this.#client = client;
  }

  async listTools(): Promise<PorticoTool[]> {
    const result = await this.#client.listTools();
    return result.tools.map((tool) => {
      const inputSchema: Record<string, unknown> = { ...tool.inputSchema };
      const properties = asRecord(inputSchema["properties"]);
      return {
        name: tool.name,
        description: tool.description ?? "",
        inputSchema,
        isWrite: properties !== null && Object.hasOwn(properties, IDEMPOTENCY_KEY_PARAM),
      };
    });
  }

  async callTool(
    name: string,
    args: Readonly<Record<string, unknown>>,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<ToolOutcome> {
    const result = await this.#client.callTool(
      { name, arguments: { ...args } },
      undefined,
      options.signal === undefined ? undefined : { signal: options.signal },
    );
    const text = firstText((result as { content?: unknown }).content);
    return parseToolOutcome(text);
  }

  async close(): Promise<void> {
    await this.#client.close();
  }
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export class McpPorticoConnector implements PorticoConnector {
  readonly #url: URL;

  /**
   * `allowInsecureHttp`：允许用明文 http 连接非本机地址。默认不允许（第 10 轮复核 R10-11）：
   * 断言在有效期内可以重放，只能走 https，或者本机回环。
   */
  constructor(url: string, options: { readonly allowInsecureHttp?: boolean } = {}) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error("Portico 的 MCP 地址不是合法的 URL");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("Portico 的 MCP 地址必须是 http 或 https");
    }
    if (parsed.username !== "" || parsed.password !== "") {
      throw new Error("Portico 的 MCP 地址不能带账号");
    }
    if (parsed.protocol === "http:" && !LOOPBACK_HOSTS.has(parsed.hostname) && options.allowInsecureHttp !== true) {
      throw new Error(
        "Portico 的 MCP 地址不是本机时必须用 https：调用人断言在有效期内可以重放，不能明文传输。" +
          "确实在隔离内网里、要用 http 时，设置 PORTICO_BOT_ALLOW_INSECURE_PORTICO_URL=1。",
      );
    }
    this.#url = parsed;
  }

  async open(assertion: string): Promise<PorticoSession> {
    const client = new Client({ name: "portico-im-bot", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(this.#url, {
      requestInit: { headers: { authorization: `Bearer ${assertion}` } },
    });
    try {
      await client.connect(transport);
    } catch (error) {
      await client.close().catch(() => undefined);
      throw error;
    }
    return new McpPorticoSession(client);
  }
}
