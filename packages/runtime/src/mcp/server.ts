/**
 * Portico 的 MCP 服务 —— 挂到 Obot 上的那一层。
 *
 * 部署形态：Obot 里注册为 runtime=remote 的 MCP Server，并勾选 injectObotHeaders
 * （X-Obot-User-Id、X-Obot-IDP-Groups）。Obot 负责认证员工并把归属头传进来，
 * 本服务负责把组翻译成权限与数据范围，再经 GatewayPort 走既有的两层鉴权。
 *
 * 为什么不用 `McpServer`（SDK 的高层 API）：
 *   SDK 的 `McpServer#setToolRequestHandlers` 会把 `arguments` 交给
 *   `validateToolInput` → `safeParseAsync(inputSchema, args)`，而 inputSchema 是 zod。
 *   zod 的 `z.object` 默认剥掉未知键、可能做类型转换或补默认值——那样
 *   `additionalProperties:false` 的拒绝语义就没了（D-21 / D-01 / D-07）。
 *
 *   改用底层 `Server` + `setRequestHandler(CallToolRequestSchema)`：它在协议层只做
 *   `CallToolRequestSchema.parse(request)`，而其中的 `arguments` 是
 *   `z.record(z.string(), z.unknown()).optional()` —— 只要求"是个字符串键的对象"，
 *   不检查内容、不做类型转换。入参因此原样到达 handler，由 @portico/contract 的
 *   Ajv 统一校验（与 Python 版同一个校验器、同一份 schema）。
 *
 * D-17：所有调用都走 GatewayPort（LocalGateway），不绕过它直接调适配器。
 * Python 的 server.py 是直连适配器的，那条路径没有超时、没有审计。
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

import type { CapabilityContract, CapabilitySummary } from "@portico/contract";

import type { GatewayPort, InvocationResult } from "../gateway.ts";
import { Forbidden, PorticoError, ValidationError } from "../errors.ts";
import type { Actor } from "../identity.ts";
import type { CapabilityRegistry } from "../registry.ts";
import type { HeaderBag } from "../integrations/obot.ts";
import { IdentityBridge, ObotAuthenticator } from "../integrations/obot.ts";
import type { Authenticator } from "../auth/authenticator.ts";
import type { AuthConfig } from "../auth/factory.ts";
import { readAuthConfigFromEnv } from "../auth/factory.ts";
import { assertGatewaySecret } from "../auth/secret.ts";

/** MCP 工具名 → 能力 ID。工具名用下划线，契约 ID 用点号（与 Python 版一致）。 */
export interface ToolBinding {
  readonly toolName: string;
  readonly capabilityId: string;
  readonly description: string;
}

export const CONTROL_TOOL_LIST_CAPABILITIES = "list_capabilities";

export const DEFAULT_TOOLS: readonly ToolBinding[] = [
  {
    toolName: "erp_order_search",
    capabilityId: "erp.order.search",
    description:
      "按时间区间与区域查询销售订单明细。金额为含税人民币口径。" +
      "结果超过 page_size 时返回 next_cursor：把它原样作为 cursor 传入可取下一页，" +
      "翻页期间其余参数必须保持不变；next_cursor 为 null 表示已取完。",
  },
  {
    toolName: "crm_customer_update_note",
    capabilityId: "crm.customer.update_note",
    description: "给指定客户追加一条跟进备注。只能追加，不覆盖历史。需幂等键。",
  },
];

/** 幂等键在参数里的字段名（定义在 idempotency.ts，这里重新导出便于调用方使用）。 */
export {
  IDEMPOTENCY_KEY_PARAM,
  IDEMPOTENCY_KEY_PATTERN,
  MAX_IDEMPOTENCY_KEY_LENGTH,
  isValidIdempotencyKey,
} from "../idempotency.ts";
import {
  IDEMPOTENCY_KEY_PARAM,
  IDEMPOTENCY_KEY_PATTERN,
  MAX_IDEMPOTENCY_KEY_LENGTH,
} from "../idempotency.ts";

/** 共享密钥校验挪到了 auth/secret.ts（避免循环导入），这里保留原导出路径。 */
export { MIN_SECRET_LENGTH, assertGatewaySecret } from "../auth/secret.ts";

/** 控制工具的入参结构：不接受任何参数。 */
const EMPTY_INPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {},
} as const;

export interface PorticoMcpAppOptions {
  readonly gateway: GatewayPort;
  readonly registry: CapabilityRegistry;
  readonly bridge: IdentityBridge;
  /**
   * 认证方式二选一：
   *   - `gatewaySecret`：obot 模式（认证接口抽出之前唯一的形态，保持兼容）；
   *   - `authenticator`：任意认证模式（见 auth/factory.ts）。
   */
  readonly gatewaySecret?: string;
  readonly authenticator?: Authenticator;
  readonly orgId?: string;
  readonly tools?: readonly ToolBinding[];
}

/**
 * 把网关、注册中心、身份桥组装成一个可调用的服务。
 *
 * 与 Python 版的 PorticoMcpApp 对应，但调用走 GatewayPort（D-17），
 * 且适配器由调用方注入（runtime 不能依赖 mock-legacy）。
 */
export class PorticoMcpApp {
  readonly gateway: GatewayPort;
  readonly registry: CapabilityRegistry;
  readonly bridge: IdentityBridge;
  readonly authenticator: Authenticator;
  /** obot 模式下的网关共享密钥；其他模式为空串。 */
  readonly gatewaySecret: string;
  readonly tools: readonly ToolBinding[];
  readonly #orgId: string;

  constructor(options: PorticoMcpAppOptions) {
    if (options.authenticator !== undefined && options.gatewaySecret !== undefined) {
      // 两样都给时无法判断调用方想要哪种信任边界，不猜
      throw new ValidationError("gatewaySecret 与 authenticator 只能二选一");
    }
    if (options.authenticator !== undefined) {
      this.authenticator = options.authenticator;
      this.gatewaySecret = "";
    } else {
      // D-26：与 readConfigFromEnv 用同一份校验，直接构造也不能用"x"这样的密钥
      const secret = options.gatewaySecret ?? "";
      assertGatewaySecret(secret);
      this.authenticator = new ObotAuthenticator(secret);
      this.gatewaySecret = secret;
    }
    this.gateway = options.gateway;
    this.registry = options.registry;
    this.bridge = options.bridge;
    this.#orgId = options.orgId ?? "org-demo";
    this.tools = options.tools ?? DEFAULT_TOOLS;
  }

  get orgId(): string {
    return this.#orgId;
  }

  // ---- 身份 ----

  /**
   * 同步版本，只用于 obot 模式（测试与旧调用方）。
   * 其他模式的凭据校验可能是异步的（例如 JWT 验签），请用 {@link authenticate}。
   */
  actorFromHeaders(headers: HeaderBag): Actor {
    if (!(this.authenticator instanceof ObotAuthenticator)) {
      throw new ValidationError(
        `actorFromHeaders 只用于 obot 模式；当前是 ${this.authenticator.mode}，请用 authenticate()`,
      );
    }
    return this.bridge.resolve(this.authenticator.attributionFromHeaders(headers));
  }

  /** 按当前认证模式解析调用人，再映射成 Actor（认证设计 §5）。 */
  async authenticate(headers: HeaderBag): Promise<Actor> {
    return this.bridge.resolveCaller(await this.authenticator.authenticate(headers));
  }

  // ---- 能力发现 ----

  /**
   * 走网关的 discover，不直接问注册中心：网关会再套一层停用名单（员工停用、能力临时停用），
   * 列表与实际能否调用保持一致（第 10 轮复核 R10-03）。
   */
  listCapabilities(actor: Actor): CapabilitySummary[] {
    return this.gateway.discover(actor);
  }

  // ---- 工具 ----

  toolFor(toolName: string): ToolBinding | undefined {
    return this.tools.find((binding) => binding.toolName === toolName);
  }

  /**
   * tools/list 的输入结构。
   *
   * 除了一处注入，返回的就是契约里的 input_schema 原文：不做类型转换、不剥键、
   * 不补默认值——模型看到的和网关校验的是同一份东西（D-21）。
   *
   * 注入的那一处：有副作用的能力需要幂等键，而幂等键是传输层的事，不属于业务契约。
   * 若把它留给模型随便塞进参数，`additionalProperties:false` 会把它拒掉；
   * 若让 Ajv 放行它，又会污染"参数即契约"这条不变量。所以在这里显式加上，
   * 由 resolveInvocation 剥离后再交给网关（D-22）。
   */
  inputSchemaFor(contract: CapabilityContract): Record<string, unknown> {
    const schema = structuredClone(contract.inputSchema) as Record<string, unknown>;
    if (contract.sideEffect === "none") {
      return schema;
    }

    const properties = (schema["properties"] ?? {}) as Record<string, unknown>;
    if (Object.hasOwn(properties, IDEMPOTENCY_KEY_PARAM)) {
      // 注册时已经拒过一次（registry.ts）；这里再挡一次，防止绕过注册中心直接构造。
      throw new ValidationError(`契约不得声明 ${IDEMPOTENCY_KEY_PARAM} 字段`);
    }
    properties[IDEMPOTENCY_KEY_PARAM] = {
      type: "string",
      minLength: 1,
      maxLength: MAX_IDEMPOTENCY_KEY_LENGTH,
      pattern: IDEMPOTENCY_KEY_PATTERN.source,
      description:
        "幂等键。同一键重放不会产生第二次业务副作用；同一键配不同参数会被拒绝。" +
        "请为每条新的业务指令生成新的键。允许的字符：字母、数字与 . _ : -，长度 1–128。",
    };
    schema["properties"] = properties;
    const required = Array.isArray(schema["required"])
      ? (schema["required"] as string[])
      : [];
    schema["required"] = [...required, IDEMPOTENCY_KEY_PARAM];
    return schema;
  }

  /** 组装 tools/list 的返回。契约不存在或未发布时不列出该工具。 */
  listTools(): { name: string; description: string; inputSchema: Record<string, unknown> }[] {
    const listed = [
      {
        name: CONTROL_TOOL_LIST_CAPABILITIES,
        description: "列出当前调用人有权使用的能力",
        inputSchema: { ...EMPTY_INPUT_SCHEMA } as Record<string, unknown>,
      },
    ];

    for (const binding of this.tools) {
      const contract = this.registry.latest(binding.capabilityId);
      if (contract === null) {
        continue;
      }
      listed.push({
        name: binding.toolName,
        description: binding.description,
        inputSchema: this.inputSchemaFor(contract),
      });
    }

    return listed;
  }

  /**
   * 给某个调用人的 tools/list：只列他能用的能力（走网关的 discover，带停用名单），控制工具总是列出。
   *
   * 2026-12-23 终端实测发现：只读员工也能看到写工具，模型选了它，员工确认之后才被拒绝。
   * 这是体验问题，不是安全边界——调用时网关照样鉴权；这里只是不给模型看用不了的工具。
   */
  listToolsFor(actor: Actor): { name: string; description: string; inputSchema: Record<string, unknown> }[] {
    const visible = new Set(this.gateway.discover(actor).map((summary) => summary.capability_id));
    return this.listTools().filter((tool) => {
      if (tool.name === CONTROL_TOOL_LIST_CAPABILITIES) {
        return true;
      }
      const binding = this.toolFor(tool.name);
      return binding !== undefined && visible.has(binding.capabilityId);
    });
  }

  // ---- 调用 ----

  /**
   * 经网关调用一个能力。所有鉴权、超时、审计都在网关里发生（D-17）。
   *
   * Python 版在这里自己做了一遍 policy + validate_input + 幂等键检查，
   * 再把 ExecutionContext 直接交给适配器——那条路径没有超时，也没有审计。
   */
  async call(
    actor: Actor,
    capabilityId: string,
    params: Record<string, unknown>,
    options: { idempotencyKey?: string | null } = {},
  ): Promise<InvocationResult> {
    return this.gateway.invoke(actor, capabilityId, params, {
      idempotencyKey: options.idempotencyKey ?? null,
    });
  }
}

/** 把一个工具的调用参数拆成"业务参数 + 幂等键"。 */
export function resolveInvocation(
  contract: CapabilityContract,
  args: Record<string, unknown>,
): { params: Record<string, unknown>; idempotencyKey: string | null } {
  if (contract.sideEffect === "none") {
    return { params: toNullPrototypeParams(args), idempotencyKey: null };
  }

  const params = toNullPrototypeParams(args, IDEMPOTENCY_KEY_PARAM);
  const key = args[IDEMPOTENCY_KEY_PARAM];
  // 类型不对就交给网关按"缺少幂等键"处理，不要在这里猜
  return { params, idempotencyKey: typeof key === "string" ? key : null };
}

/**
 * 把参数拷到一个 null 原型对象上，可排除某个键。
 *
 * 为什么必须拷：SDK 的协议层用 zod 的 `z.record` 装配 `arguments`，而 zad 用的是
 * 普通对象。如果它是用 `obj["__proto__"] = v` 装配的，`args` 的原型就已经被替换，
 * 下游 `params.region` 会沿原型链读到攻击者给的值。拷到 null 原型上之后，
 * 无论上游发生了什么，交给网关的都只是一张纯字典型的表。
 */
export function toNullPrototypeParams(
  args: Record<string, unknown>,
  omitKey?: string,
): Record<string, unknown> {
  const params: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [key, value] of Object.entries(args)) {
    if (omitKey !== undefined && key === omitKey) {
      continue;
    }
    params[key] = value;
  }
  return params;
}

/** 从 handler 的 extra 里取头所需的最小结构（只依赖我们真正用到的字段）。 */
export interface RequestExtraLike {
  readonly requestInfo?: { readonly headers?: HeaderBag };
}

/** 从 handler 的 extra 里取 HTTP 头。 */
export function headersFromExtra(extra: RequestExtraLike): HeaderBag {
  const headers = extra.requestInfo?.headers;
  if (headers === undefined || Object.keys(headers).length === 0) {
    // 与 Python 一致：没有 HTTP 上下文就没法确认调用人，直接拒
    throw new ValidationError("缺少 HTTP 请求上下文，本服务只支持 HTTP 传输");
  }
  return headers;
}

/** 工具调用结果的统一形状：成功带 result，失败带 error.code 与 message。 */
interface ToolResponse {
  readonly status: "succeeded" | "failed";
  readonly result?: unknown;
  readonly error?: { readonly code: string; readonly message: string };
  /**
   * 本次调用的追踪号。
   *
   * 成功与失败都带：错误响应原来只在 details 里给，成功响应完全没有，导致
   * 调用方（以及 smoke）没法把"这一次调用"和审计表里的行对起来，只能"取最近
   * 一条"（§15 第 3 条 / S-9）。
   */
  readonly trace_id?: string;
  /**
   * 本次结果的数据密级（契约的 data_classification）。只在成功时给。
   *
   * 调用方据此决定结果能不能进大模型上下文：restricted 不能（第 10 轮复核 R10-02）。
   * 调用方读不到或不认识这个值时必须按 restricted 处理。
   */
  readonly data_classification?: string;
}

/** 结构化日志的输出口。与 http.ts 的 Logger 同形，避免循环引用所以在这里重声明。 */
export type McpToolLogger = (line: string) => void;

/**
 * 工具层内部错误的一行日志。
 *
 * 只有四个字段，且**不含 message 与 stack**：那两者可能带上游数据
 * （客户名、订单号、SQL 片段），一旦进日志就会顺着采集系统扩散。
 * `reason` 只放构造函数名，够定位"是哪一类错误"。
 */
export interface McpInternalErrorEvent {
  readonly event: "mcp.internal_error";
  readonly reason: string;
  readonly trace: string;
  readonly tool: string;
}

/** 取错误的构造函数名。不用 `error.name`：子类可以改写它，`constructor.name` 更稳定。 */
export function errorKind(error: unknown): string {
  if (error instanceof Error) {
    const name = (error.constructor as { name?: string } | undefined)?.name;
    if (typeof name === "string" && name !== "") {
      return name;
    }
    return "Error";
  }
  return typeof error;
}

/**
 * 记一行内部错误日志。只记构造函数名，不记 message/stack——
 * 那两者可能带上游数据（客户名、订单号、SQL 片段）。
 */
function logInternalError(
  logger: McpToolLogger | undefined,
  context: { trace: string; toolName: string },
  error: unknown,
): void {
  if (logger === undefined) {
    return;
  }
  const event: McpInternalErrorEvent = {
    event: "mcp.internal_error",
    reason: errorKind(error),
    trace: context.trace,
    tool: context.toolName,
  };
  try {
    logger(JSON.stringify(event));
  } catch {
    // 日志不能拖垮请求：logger 是调用方注入的，可能自己坏掉
  }
}

function toText(payload: unknown): { type: "text"; text: string }[] {
  return [{ type: "text", text: JSON.stringify(payload, null, 2) }];
}

/**
 * 工具调用的统一收口：错误必须变成结构化的可判断信息，而不是抛栈。
 *
 * Agent 依赖 error.code 决定重试还是停手，所以绝不能把异常糊成 500。
 */
async function runTool(
  app: PorticoMcpApp,
  extra: RequestExtraLike,
  capabilityId: string,
  args: Record<string, unknown>,
  options: { logger?: McpToolLogger; trace: string; toolName: string },
): Promise<{ content: { type: "text"; text: string }[] }> {
  try {
    const actor = await app.authenticate(headersFromExtra(extra));
    const contract = app.registry.latest(capabilityId);
    if (contract === null) {
      throw new Forbidden("能力不存在或无权访问");
    }
    const { params, idempotencyKey } = resolveInvocation(contract, args);
    const result = await app.call(actor, capabilityId, params, { idempotencyKey });
    // 按实际执行的版本取密级；取不到就报 restricted（宁可让调用方少看，也不多给模型）
    const executed = app.registry.get(capabilityId, result.version);
    const payload: ToolResponse = {
      status: "succeeded",
      result: result.result,
      trace_id: result.traceId,
      data_classification: executed?.dataClassification ?? "restricted",
    };
    return { content: toText(payload) };
  } catch (error) {
    if (error instanceof PorticoError) {
      const payload: ToolResponse = {
        status: "failed",
        error: { code: error.code, message: error.message },
      };
      return { content: toText(payload) };
    }
    // 非平台错误：回给调用方的仍然只有 INTERNAL（细节不外泄），
    // 但**必须记一行日志**——否则这类失败在服务端既无审计也无痕迹。
    logInternalError(options.logger, options, error);
    const payload: ToolResponse = {
      status: "failed",
      error: { code: "INTERNAL", message: "服务内部错误" },
    };
    return { content: toText(payload) };
  }
}

/**
 * 组装一个 MCP Server：tools/list 与 tools/call 两个 handler。
 *
 * SDK 把 `Server` 标为 deprecated，建议用 `McpServer`。这里**有意**用底层 `Server`：
 * `McpServer` 会把 `arguments` 交给 zod 的 `safeParse` 做类型转换与剥键（D-21）。
 */
/* eslint-disable @typescript-eslint/no-deprecated -- 见上：绕过 zod 是 D-21 的前提 */
export interface McpServerToolsOptions {
  /** 结构化日志（一行一个 JSON）。缺省不输出。 */
  readonly logger?: McpToolLogger;
  /** 本次请求的追踪号，写进工具层日志以便与 HTTP 层的行串起来。 */
  readonly trace?: string;
}

export function buildMcpServer(app: PorticoMcpApp, options: McpServerToolsOptions = {}): Server {
  const logger = options.logger;
  const trace = options.trace ?? "mcp_tool";
  const server = new Server(
    { name: "portico", version: "0.0.0" },
    {
      capabilities: { tools: {} },
      instructions:
        "企业业务能力网关。可查询订单、更新客户备注。" +
        "所有结果都已按调用人的授权范围过滤；不要尝试通过参数扩大可见范围。",
    },
  );
  /* eslint-enable @typescript-eslint/no-deprecated */

  server.setRequestHandler(ListToolsRequestSchema, async (_request, extra) => {
    // 经 HTTP 的请求一定带头（HTTP 层先认证过，D-33）：按调用人过滤。
    // 没有 HTTP 上下文只发生在进程内传输（测试用的 InMemoryTransport），这时列出全部，与原来一致。
    const headers = (extra as RequestExtraLike).requestInfo?.headers;
    if (headers === undefined || Object.keys(headers).length === 0) {
      return { tools: app.listTools() };
    }
    try {
      const actor = await app.authenticate(headers);
      return { tools: app.listToolsFor(actor) };
    } catch (error) {
      // 认证失败：只给控制工具（调用它会拿到结构化的 UNAUTHORIZED），不给业务工具的 schema
      if (!(error instanceof PorticoError)) {
        logInternalError(logger, { trace, toolName: "tools/list" }, error);
      }
      return { tools: app.listTools().filter((tool) => tool.name === CONTROL_TOOL_LIST_CAPABILITIES) };
    }
  });

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const args = request.params.arguments ?? {};

    if (request.params.name === CONTROL_TOOL_LIST_CAPABILITIES) {
      // D-24：控制工具的 schema 声明了 additionalProperties:false，handler 也必须
      // 真的拒绝多余参数——否则 schema 与行为自相矛盾，调用方会以为参数被看见了。
      const extraKeys = Object.keys(args);
      if (extraKeys.length > 0) {
        return {
          content: toText({
            status: "failed",
            error: {
              code: "VALIDATION_ERROR",
              message: `list_capabilities 不接受参数：${extraKeys.join(", ")}`,
            },
          }),
        };
      }
      try {
        const actor = await app.authenticate(headersFromExtra(extra));
        return {
          content: toText({ capabilities: app.listCapabilities(actor) }),
        };
      } catch (error) {
        if (error instanceof PorticoError) {
          return {
            content: toText({
              status: "failed",
              error: { code: error.code, message: error.message },
            }),
          };
        }
        // 与 runTool 同样的处理：细节不外泄，但**必须记一行**。
        logInternalError(logger, { trace, toolName: request.params.name }, error);
        return {
          content: toText({
            status: "failed",
            error: { code: "INTERNAL", message: "服务内部错误" },
          }),
        };
      }
    }

    const binding = app.toolFor(request.params.name);
    if (binding === undefined) {
      return {
        content: toText({
          status: "failed",
          error: { code: "VALIDATION_ERROR", message: `未知工具：${request.params.name}` },
        }),
      };
    }

    return runTool(app, extra, binding.capabilityId, args, {
      ...(logger === undefined ? {} : { logger }),
      trace,
      toolName: request.params.name,
    });
  });

  return server;
}

// ---- 启动 ----

export interface McpServerConfig {
  /** obot 模式下的网关共享密钥；其他模式为空串。 */
  readonly gatewaySecret: string;
  /** 认证配置。缺省时按 gatewaySecret 走 obot 模式（兼容旧调用方）。 */
  readonly auth?: AuthConfig;
  readonly orgId: string;
  readonly host: string;
  readonly port: number;
}

/** 排队监听地址：默认只绑本机，避免把没有 TLS 的适配器暴露到网络上（⑨）。 */
export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 8099;

/** 端口只接受十进制数字串：Number("0x1f90") 与 Number("1e3") 都会被接受，不能这么放。 */
const DECIMAL_PORT = /^\d+$/;

/**
 * 从环境变量读配置。缺失或不合规时抛错，由 main 捕获后以退出码 1 结束。
 *
 * 对应 Python 的 create_app_from_env（那里用 SystemExit）。
 */
export function readConfigFromEnv(env: Record<string, string | undefined>): McpServerConfig {
  // 认证模式（obot / dev-token）及其凭据；D-26 的密钥校验也在这里面
  const auth = readAuthConfigFromEnv(env);

  // D-27：空串会让 server.listen(port, "") 绑到 :: / 0.0.0.0，悄悄绕开默认值
  const rawHost = env["PORTICO_HOST"];
  const host = rawHost ?? DEFAULT_HOST;
  if (host.trim() === "") {
    throw new ValidationError("PORTICO_HOST 不能为空串或全空白；如需绑所有地址请显式写 0.0.0.0");
  }

  const rawPort = env["PORTICO_PORT"];
  const portText = rawPort ?? String(DEFAULT_PORT);
  if (!DECIMAL_PORT.test(portText)) {
    throw new ValidationError(`PORTICO_PORT 必须是十进制数字：${portText}`);
  }
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new ValidationError(`PORTICO_PORT 超出范围（1–65535）：${portText}`);
  }

  return {
    gatewaySecret: auth.mode === "obot" ? auth.gatewaySecret : "",
    auth,
    orgId: env["PORTICO_ORG_ID"] ?? "org-demo",
    host,
    port,
  };
}
