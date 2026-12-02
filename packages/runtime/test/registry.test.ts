/**
 * 注册中心测试。
 *
 * test_registry_rejects_silent_overwrite 来自 poc-python-final:poc/tests/test_contract.py，
 * 第 2 步因依赖 runtime 推迟到这里，测试名保持不变。
 * 其余是第 3 步新增的：注册时校验契约、注册时预编译 input_schema、版本排序。
 */
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { CapabilityContract, InvalidContract, loadContract } from "@portico/contract";

import { CapabilityRegistry } from "../src/index.ts";
import { EXAMPLES, actorFor, makeDirectory, makeIdp } from "./fixtures.ts";

function publishedErp(): CapabilityContract {
  return loadContract(join(EXAMPLES, "erp.order.search.json")).withStatus("published");
}

describe("test_contract.py", () => {
  it("test_registry_rejects_silent_overwrite", () => {
    // 同一 id+version 不能覆盖注册——改契约必须升版本，否则正在调用的 Agent 会突然换语义。
    const registry = new CapabilityRegistry();
    const contract = loadContract(join(EXAMPLES, "erp.order.search.json"));
    registry.register(contract);

    expect(() => {
      registry.register(contract);
    }).toThrow(InvalidContract);
  });
});

describe("registry 的注册期检查", () => {
  it("注册时校验契约：非法声明在注册这一刻就被拒", () => {
    // 与 registry.py 一致：register 先跑 validate_contract，而不是信任调用方"已经校验过"。
    const raw = loadContract(join(EXAMPLES, "erp.order.search.json")).raw;
    const broken = new CapabilityContract({ ...raw, risk_level: "read_only", side_effect: "idempotent_write" });
    const registry = new CapabilityRegistry();

    expect(() => {
      registry.register(broken);
    }).toThrow(InvalidContract);
  });

  it("注册时预编译 input_schema：编译失败转成 InvalidContract", () => {
    // input_schema 里写了一个非法 JSON Schema 类型。契约 schema 对这一层只做浅约束，
    // 因此必须靠注册期的 Ajv 编译把它挡下来，不能等到第一次调用才炸。
    const raw = loadContract(join(EXAMPLES, "erp.order.search.json")).raw;
    const broken = new CapabilityContract({
      ...raw,
      status: "published",
      input_schema: {
        type: "object",
        additionalProperties: false,
        required: [],
        properties: { region: { type: "nonsense" } },
      },
    });
    const registry = new CapabilityRegistry();

    expect(() => {
      registry.register(broken);
    }).toThrow(InvalidContract);
  });

  it("D-12 input_schema 含未知关键字时注册被拒（维持 Ajv strict）", () => {
    // Python 会接受这份契约，然后在该能力第一次被调用时抛 500。
    // TS 选择在发布期就拒绝：契约 schema 允许任意键，Ajv strict 不允许未知关键字。
    // 这条测试锁住"维持严格"这个决定，防止有人为了让契约"更宽容"而关掉 strict。
    const raw = loadContract(join(EXAMPLES, "erp.order.search.json")).raw;
    const withUnknownKeyword = new CapabilityContract({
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
      registry.register(withUnknownKeyword);
    }).toThrow(InvalidContract);
  });

  it("latest 按版本元组取最高版本，不按字符串", () => {
    // "1.10.0" 在字符串序里小于 "1.2.0"，按字符串取 latest 会退回旧版本。
    const registry = new CapabilityRegistry();
    const base = publishedErp();
    const older = new CapabilityContract({ ...base.raw, version: "1.2.0" });
    const newer = new CapabilityContract({ ...base.raw, version: "1.10.0" });
    registry.register(older);
    registry.register(newer);

    expect(registry.latest("erp.order.search")?.version).toBe("1.10.0");
    expect(registry.versions("erp.order.search").map((contract) => contract.version)).toEqual([
      "1.10.0",
      "1.2.0",
    ]);
  });

  it("R10-06：latest 优先已发布版本——更高的草稿版本不会挡住已发布的旧版本", () => {
    const registry = new CapabilityRegistry();
    const base = publishedErp();
    registry.register(new CapabilityContract({ ...base.raw, version: "1.2.0" }));
    registry.register(new CapabilityContract({ ...base.raw, version: "1.3.0", status: "draft" }));

    expect(registry.latest("erp.order.search")?.version).toBe("1.2.0");
    // 反向探针：全是草稿时仍返回最高的草稿（调用方按不可发现拒绝）
    const drafts = new CapabilityRegistry();
    drafts.register(new CapabilityContract({ ...base.raw, version: "1.2.0", status: "draft" }));
    drafts.register(new CapabilityContract({ ...base.raw, version: "1.3.0", status: "draft" }));
    expect(drafts.latest("erp.order.search")?.version).toBe("1.3.0");
  });

  it("get 按 id+version 精确取，取不到返回 null", () => {
    const registry = new CapabilityRegistry();
    registry.register(publishedErp());

    expect(registry.get("erp.order.search", "1.2.0")?.version).toBe("1.2.0");
    expect(registry.get("erp.order.search", "9.9.9")).toBeNull();
  });

  it("registerAll 的 publish 会把 draft 提升为 published（否则发现接口看不见）", () => {
    const directory = makeDirectory();
    const idp = makeIdp(directory);
    const registry = new CapabilityRegistry();
    registry.registerAll([loadContract(join(EXAMPLES, "erp.order.search.json"))], {
      publish: true,
    });

    const visible = registry.discover(actorFor(idp, "U-1001"));

    expect(visible.map((summary) => summary.capability_id)).toEqual(["erp.order.search"]);
  });
});

describe("D-34 契约不得声明 idempotency_key", () => {
  it("注册期就拒绝声明了 idempotency_key 的契约", () => {
    // idempotency_key 是传输层参数：MCP 层会注入它、再从参数里剥掉，
    // 契约里再声明一份就会被静默覆盖，让调用方以为传了个业务字段。
    const raw = loadContract(join(EXAMPLES, "crm.customer.update_note.json")).raw;
    const declared = new CapabilityContract({
      ...raw,
      status: "published",
      input_schema: {
        type: "object",
        additionalProperties: false,
        required: ["customer_id", "note", "expected_version", "idempotency_key"],
        properties: {
          customer_id: { type: "string", description: "客户 ID" },
          note: { type: "string", description: "备注" },
          expected_version: { type: "integer", description: "版本号" },
          idempotency_key: { type: "string", description: "契约里不该出现" },
        },
      },
    });
    const registry = new CapabilityRegistry();

    expect(() => {
      registry.register(declared);
    }).toThrow(InvalidContract);
    expect(() => {
      registry.register(declared);
    }).toThrow(/idempotency_key/);
  });

  it("不声明它的契约照常注册（避免守卫过宽）", () => {
    const registry = new CapabilityRegistry();

    expect(() => {
      registry.register(publishedErp());
    }).not.toThrow();
  });
});
