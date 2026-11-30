/**
 * D-07 / D-21：MCP 层不重塑入参。
 *
 * 这三条不是"锦上添花"——它们守的是同一件事：**模型发什么，网关就收到什么**。
 * 一旦中间有人剥键、做类型转换、补默认值或丢掉 `__proto__` 键，
 * `additionalProperties:false` 的拒绝语义与 D-01（不校验 format）就都失效了，
 * 而且失效得很安静。
 *
 * 测试分两层：
 *   1. 协议层（SDK 的 CallToolRequestSchema.parse）到底做了什么 —— 直接断言它的行为；
 *   2. 端到端（真发一个 HTTP 请求）—— 断言最终到达网关的参数与客户端发出的一致。
 */
import { describe, expect, it } from "vitest";

import {
  CallToolRequestSchema,
  type CallToolRequest,
} from "@modelcontextprotocol/sdk/types.js";

import {
  AdapterRegistry,
  Auditor,
  CapabilityRegistry,
  ExecutionContext,
  GroupPolicy,
  IdentityBridge,
  InvalidContract,
  LocalGateway,
  PorticoMcpApp,
  ValidationError,
  type Adapter,
  type HeaderBag,
} from "@portico/runtime";
import { loadContract, CapabilityContract } from "@portico/contract";

import { join } from "node:path";

import { EXAMPLES, makeRegistry } from "./fixtures.ts";

const SECRET = "d21-test-secret-123456";

function headersFor(groups: string): HeaderBag {
  return {
    "x-portico-gateway-secret": SECRET,
    "x-obot-user-id": "U-1001",
    "x-obot-idp-groups": groups,
  };
}

/** 记录网关实际收到的参数，用来断言"没有被中途改写"。 */
class RecordingAdapter implements Adapter {
  readonly ref: string;
  readonly received: Record<string, unknown>[] = [];

  constructor(ref: string) {
    this.ref = ref;
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- 只是记录参数，没有可等待的
  async execute(ctx: ExecutionContext): Promise<Record<string, unknown>> {
    this.received.push({ ...ctx.params });
    return { ok: true };
  }
}

interface Harness {
  readonly app: PorticoMcpApp;
  readonly erp: RecordingAdapter;
  readonly crm: RecordingAdapter;
}

function makeHarness(): Harness {
  const erp = new RecordingAdapter("adapter://erp/rest-v2");
  const crm = new RecordingAdapter("adapter://crm/rest-v1");
  const adapters = new AdapterRegistry();
  adapters.register(erp);
  adapters.register(crm);

  const registry = makeRegistry();
  const gateway = new LocalGateway(registry, adapters, new Auditor());
  const bridge = new IdentityBridge(
    {
      "portico-sales-south": new GroupPolicy({
        permissions: ["erp.order.read", "crm.customer.read", "crm.customer.write"],
        scope: { region: ["south-china"], customer_owner: ["*"] },
      }),
    },
    { orgId: "org-demo" },
  );

  return {
    app: new PorticoMcpApp({ gateway, registry, bridge, gatewaySecret: SECRET }),
    erp,
    crm,
  };
}

function parseCall(params: { name: string; arguments?: unknown }): CallToolRequest {
  return CallToolRequestSchema.parse({ jsonrpc: "2.0", id: 1, method: "tools/call", params });
}

describe("D-07 协议层的行为（读源码之外的实测）", () => {
  it("多余键不会被协议层剥掉", () => {
    const request = parseCall({
      name: "erp_order_search",
      arguments: { start_date: "2026-11-01", end_date: "2026-11-22", extra: 1 },
    });

    expect(Object.keys(request.params.arguments ?? {}).sort()).toEqual([
      "end_date",
      "extra",
      "start_date",
    ]);
  });

  it("字符串形式的数字不做类型转换", () => {
    const request = parseCall({
      name: "erp_order_search",
      arguments: { start_date: "2026-11-01", end_date: "2026-11-22", page_size: "30" },
    });

    expect(request.params.arguments?.["page_size"]).toBe("30");
    expect(typeof request.params.arguments?.["page_size"]).toBe("string");
  });

  it("不做 format 校验：日期随便写也能过协议层", () => {
    const request = parseCall({
      name: "erp_order_search",
      arguments: { start_date: "不是日期", end_date: "也不是" },
    });

    expect(request.params.arguments?.["start_date"]).toBe("不是日期");
  });

  it("协议层会把顶层 __proto__ 键静默丢掉——所以必须在 HTTP 层拒绝", () => {
    // 这是 D-21 里唯一需要额外防线的地方：zod 用普通对象装配 record，
    // obj["__proto__"] = v 走 setter，键在到达 handler 之前就没了。
    const parsed = JSON.parse(
      '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"erp_order_search","arguments":{"__proto__":{"x":1},"a":2}}}',
    ) as unknown;
    const request = CallToolRequestSchema.parse(parsed);

    expect(Object.hasOwn(request.params.arguments ?? {}, "__proto__")).toBe(false);
    expect(Object.keys(request.params.arguments ?? {})).toEqual(["a"]);
    // 结论：靠 handler 里的 Ajv 拦不住它，必须在 HTTP 层用 parseJsonStrict 拒绝
  });
});

describe("D-21 端到端：网关收到的就是客户端发出的", () => {
  it("多余的键被拒（契约的 additionalProperties:false 仍然生效）", async () => {
    const { app } = makeHarness();
    const actor = app.actorFromHeaders(headersFor("portico-sales-south"));

    await expect(
      app.call(actor, "erp.order.search", { start_date: "2026-11-01", end_date: "2026-11-22", extra: 1 }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("字符串形式的数字不转换为整数，交给 Ajv 拒绝", async () => {
    const { app, erp } = makeHarness();
    const actor = app.actorFromHeaders(headersFor("portico-sales-south"));

    const error = await app
      .call(actor, "erp.order.search", {
        start_date: "2026-11-01",
        end_date: "2026-11-22",
        page_size: "30",
      })
      .catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).details["field"]).toBe("page_size");
    // 适配器根本没被调用：类型不对的请求到不了执行端
    expect(erp.received).toHaveLength(0);
  });

  it("不校验 format：非法日期也能穿过网关到达适配器（D-01）", async () => {
    // 第 5 轮的旧版本传的是**合法**日期，属空转（评审 §2 d）。
    // 这里传"不是日期"：D-01 规定迁移期不校验 format，所以它必须到达适配器。
    const { app, erp } = makeHarness();
    const actor = app.actorFromHeaders(headersFor("portico-sales-south"));

    await app.call(actor, "erp.order.search", {
      start_date: "不是日期",
      end_date: "2026-11-22",
    });

    expect(erp.received).toHaveLength(1);
    expect(erp.received[0]).toEqual({ start_date: "不是日期", end_date: "2026-11-22" });
  });

  it("参数原样到达执行端：没有补默认值，也没有改写", async () => {
    const { app, erp } = makeHarness();
    const actor = app.actorFromHeaders(headersFor("portico-sales-south"));

    await app.call(actor, "erp.order.search", {
      start_date: "2026-11-01",
      end_date: "2026-11-22",
    });

    // Python 的 FastMCP 会给 page_size 补默认值 30；TS 版不补——契约里也没有默认值
    expect(erp.received[0]).toEqual({
      start_date: "2026-11-01",
      end_date: "2026-11-22",
    });
  });

  it("tools/list 返回的 input_schema 与契约原文逐字段一致（只读能力）", () => {
    // 内存 deep-equal 近乎自比；真正的线路验证在 mcp_http 的 D-21 用例里
    // （经 SDK 客户端拿回 schema 再比对）。这条留作快速回归。
    const { app } = makeHarness();
    const contract = app.registry.latest("erp.order.search");
    if (contract === null) {
      throw new Error("注册中心里没有 erp.order.search");
    }

    expect(app.inputSchemaFor(contract)).toEqual(structuredClone(contract.inputSchema));
  });
});

describe("D-12 与 MCP 层的衔接", () => {
  it("注册期就拒绝含未知关键字的 input_schema，工具根本不会出现", () => {
    const raw = loadContract(join(EXAMPLES, "erp.order.search.json")).raw;
    const broken = new CapabilityContract({
      ...raw,
      status: "published",
      input_schema: {
        type: "object",
        additionalProperties: false,
        required: [],
        properties: { region: { type: "string", "x-unit": "code" } },
      },
    });
    const registry = new CapabilityRegistry();

    expect(() => {
      registry.register(broken);
    }).toThrow(InvalidContract);
  });
});
