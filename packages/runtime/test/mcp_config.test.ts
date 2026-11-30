/**
 * MCP 服务的配置与构造期约束（D-26 / D-27 / D-34）。
 *
 * 这些是"启动那一刻就该拒"的东西：密钥太短、绑定地址写成空串、端口写成字符串。
 * 它们的共同点是——一旦放行，运行时不会有任何异常，只会安静地弱化防线。
 */
import { describe, expect, it } from "vitest";

import {
  DEFAULT_HOST,
  DEFAULT_PORT,
  IDEMPOTENCY_KEY_PATTERN,
  MAX_IDEMPOTENCY_KEY_LENGTH,
  MIN_SECRET_LENGTH,
  PorticoMcpApp,
  ValidationError,
  isValidIdempotencyKey,
  readConfigFromEnv,
} from "../src/index.ts";
import { CapabilityContract } from "@portico/contract";

import { makeDirectory, makeIdp, makeRegistry } from "./fixtures.ts";
import { AdapterRegistry, Auditor, IdentityBridge, LocalGateway } from "../src/index.ts";
import type { Adapter } from "../src/index.ts";

const SECRET = "config-test-secret-12345";

class NoopAdapter implements Adapter {
  readonly ref = "adapter://noop";
  // eslint-disable-next-line @typescript-eslint/require-await -- 没有可等待的
  async execute(): Promise<Record<string, unknown>> {
    return {};
  }
}

function makeApp(gatewaySecret: string): PorticoMcpApp {
  const registry = makeRegistry();
  const adapters = new AdapterRegistry();
  adapters.register(new NoopAdapter());
  return new PorticoMcpApp({
    gateway: new LocalGateway(registry, adapters, new Auditor()),
    registry,
    bridge: new IdentityBridge({}, { orgId: "org-demo" }),
    gatewaySecret,
  });
}

describe("D-26 密钥长度（构造期与配置期都要检查）", () => {
  it("构造函数拒绝空密钥", () => {
    expect(() => makeApp("")).toThrow(ValidationError);
  });

  it("构造函数拒绝过短密钥（不只 readConfigFromEnv 检查）", () => {
    // 只查环境变量的话，直接 new PorticoMcpApp({gatewaySecret: "x"}) 仍然能用。
    expect(() => makeApp("x")).toThrow(/太短/);
    expect(() => makeApp("a".repeat(MIN_SECRET_LENGTH - 1))).toThrow(/太短/);
  });

  it("构造函数拒绝全空白密钥（长度够也不行）", () => {
    expect(() => makeApp(" ".repeat(MIN_SECRET_LENGTH + 8))).toThrow(/空白/);
    expect(() => makeApp("\t\n".repeat(10))).toThrow(/空白/);
  });

  it("长度刚好的密钥可以构造", () => {
    expect(() => makeApp("a".repeat(MIN_SECRET_LENGTH))).not.toThrow();
  });
});

describe("D-27 绑定地址与端口", () => {
  it("缺省绑定 127.0.0.1，不绑所有地址", () => {
    const config = readConfigFromEnv({ PORTICO_GATEWAY_SECRET: SECRET });

    expect(config.host).toBe(DEFAULT_HOST);
    expect(config.host).toBe("127.0.0.1");
    expect(config.port).toBe(DEFAULT_PORT);
  });

  it("PORTICO_HOST 为空串或全空白时拒绝（不能悄悄绑到 0.0.0.0）", () => {
    for (const host of ["", "   ", "\t"]) {
      expect(
        () => readConfigFromEnv({ PORTICO_GATEWAY_SECRET: SECRET, PORTICO_HOST: host }),
        JSON.stringify(host),
      ).toThrow(/PORTICO_HOST/);
    }
  });

  it("PORTICO_HOST 正常值被接受", () => {
    const config = readConfigFromEnv({ PORTICO_GATEWAY_SECRET: SECRET, PORTICO_HOST: "0.0.0.0" });

    expect(config.host).toBe("0.0.0.0");
  });

  it("PORTICO_PORT 必须是纯数字且在 1–65535 之间", () => {
    for (const port of ["", "0", "0x1f90", "1e3", "-1", "65536", " 80", "80 ", "八十"]) {
      expect(
        () => readConfigFromEnv({ PORTICO_GATEWAY_SECRET: SECRET, PORTICO_PORT: port }),
        JSON.stringify(port),
      ).toThrow(/PORTICO_PORT/);
    }
  });

  it("PORTICO_PORT 的合法值被接受", () => {
    expect(
      readConfigFromEnv({ PORTICO_GATEWAY_SECRET: SECRET, PORTICO_PORT: "8099" }).port,
    ).toBe(8099);
    expect(
      readConfigFromEnv({ PORTICO_GATEWAY_SECRET: SECRET, PORTICO_PORT: "65535" }).port,
    ).toBe(65_535);
  });

  it("密钥过短或全空白时读配置也拒绝", () => {
    expect(() => readConfigFromEnv({ PORTICO_GATEWAY_SECRET: "short" })).toThrow(/太短/);
    expect(() =>
      readConfigFromEnv({ PORTICO_GATEWAY_SECRET: " ".repeat(MIN_SECRET_LENGTH + 4) }),
    ).toThrow(/空白/);
  });
});

describe("D-34 幂等键的格式约束", () => {
  it("字符集与长度常量符合约定", () => {
    expect(MAX_IDEMPOTENCY_KEY_LENGTH).toBe(128);
    expect(IDEMPOTENCY_KEY_PATTERN.test("a")).toBe(true);
    expect(IDEMPOTENCY_KEY_PATTERN.test("A.b_c:d-1")).toBe(true);
    expect(IDEMPOTENCY_KEY_PATTERN.test("a b")).toBe(false);
    expect(IDEMPOTENCY_KEY_PATTERN.test("a/b")).toBe(false);
    expect(IDEMPOTENCY_KEY_PATTERN.test("中文")).toBe(false);
  });

  it("长度 1–128，超长或空串都不合法", () => {
    expect(isValidIdempotencyKey("a")).toBe(true);
    expect(isValidIdempotencyKey("a".repeat(128))).toBe(true);
    expect(isValidIdempotencyKey("a".repeat(129))).toBe(false);
    expect(isValidIdempotencyKey("")).toBe(false);
  });

  it("注入的 schema 带着同样的约束", () => {
    const app = makeApp(SECRET);
    const crm = app.registry.latest("crm.customer.update_note");
    if (crm === null) {
      throw new Error("缺少契约");
    }

    const schema = app.inputSchemaFor(crm);
    const properties = schema["properties"] as Record<string, Record<string, unknown>>;
    const key = properties["idempotency_key"];

    expect(key?.["minLength"]).toBe(1);
    expect(key?.["maxLength"]).toBe(MAX_IDEMPOTENCY_KEY_LENGTH);
    expect(key?.["pattern"]).toBe(IDEMPOTENCY_KEY_PATTERN.source);
  });
});

describe("D-24 list_capabilities 不接受任何参数", () => {
  it("控制工具的 schema 声明 additionalProperties:false", () => {
    const app = makeApp(SECRET);
    const control = app.listTools().find((tool) => tool.name === "list_capabilities");

    expect(control?.inputSchema["additionalProperties"]).toBe(false);
  });
});

describe("夹具自检", () => {
  it("makeDirectory / makeIdp 可用于构造真实应用（避免本文件成为孤岛）", () => {
    // 本文件用了假桥，这里确认真实夹具也接得上
    expect(makeDirectory().resolve("U-1001").subjectId).toBe("U-1001");
    expect(makeIdp().issue("U-1001")).toContain(".");
  });
});

describe("D-34 server.ts 的二次拦截", () => {
  it("绕过注册中心直接构造的契约也会被 inputSchemaFor 拒绝", () => {
    // 注册中心已经拦过一次；这里保证"没走注册中心"的调用方也拦得住。
    const raw = makeRegistry().latest("crm.customer.update_note")?.raw;
    if (raw === undefined) {
      throw new Error("缺少契约");
    }
    const contract = new CapabilityContract({
      ...raw,
      input_schema: {
        type: "object",
        additionalProperties: false,
        required: ["idempotency_key"],
        properties: { idempotency_key: { type: "string", description: "契约里不该出现" } },
      },
    });
    const app = makeApp(SECRET);

    expect(() => app.inputSchemaFor(contract)).toThrow(ValidationError);
    expect(() => app.inputSchemaFor(contract)).toThrow(/idempotency_key/);
  });
});
