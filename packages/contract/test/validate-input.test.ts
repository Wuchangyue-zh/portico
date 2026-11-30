/**
 * 入参校验（validateInput）的测试。
 *
 * 与 Python 的 test_contract.py 没有对应项：这些是第 2 轮评审要求的补充测试，
 * 覆盖 validateInput 的报错口径（D-10）与 D-01 在入参侧的落地。
 *
 * 关键点：入参来自模型，不可信。这里只报第一个错误（allErrors: false），
 * 报错要指到具体字段，并带上底层 Ajv 错误作为 cause。
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { CapabilityContract, ValidationError, loadContract, validateInput } from "../src/index.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const EXAMPLES = join(REPO_ROOT, "specs", "examples");

interface JsonObject {
  [key: string]: JsonValue;
}
type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;

function asObject(value: JsonValue | undefined): JsonObject {
  return value as JsonObject;
}

function readExample(name: string): JsonObject {
  return JSON.parse(readFileSync(join(EXAMPLES, name), "utf8")) as JsonObject;
}

function catchValidationError(run: () => void): ValidationError {
  let thrown: unknown;
  try {
    run();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(ValidationError);
  return thrown as ValidationError;
}

describe("validate_input", () => {
  it("根路径缺字段：field 为 <root>，并带上 capability_id", () => {
    const contract = loadContract(join(EXAMPLES, "crm.customer.update_note.json"));

    const error = catchValidationError(() => {
      validateInput(contract, { customer_id: "C-1001" });
    });

    expect(error.details["field"]).toBe("<root>");
    expect(error.details["capability_id"]).toBe("crm.customer.update_note");
    // 只报第一个错误：入参不可信，收集全部错误是给攻击者留的放大面
    expect(error.message).toContain("must have required property");
  });

  it("嵌套字段：field 用斜杠路径指向具体位置", () => {
    // 两个示例能力的入参都是扁平的，这里临时造一个嵌套 schema。
    // 契约 schema 对 input_schema 内部只做很浅的约束，这种写法本身是合法的。
    const data = readExample("crm.customer.update_note.json");
    data["input_schema"] = {
      type: "object",
      additionalProperties: false,
      required: ["filter"],
      properties: {
        filter: {
          type: "object",
          description: "过滤条件",
          required: ["region"],
          properties: { region: { type: "string", description: "区域代码" } },
        },
      },
    };
    const contract = new CapabilityContract(data);

    const error = catchValidationError(() => {
      validateInput(contract, { filter: { region: 42 } });
    });

    expect(error.details["field"]).toBe("filter/region");
    expect(error.details["capability_id"]).toBe("crm.customer.update_note");
  });

  it("越界数值：field 指到具体字段，cause 是底层校验错误", () => {
    const contract = loadContract(join(EXAMPLES, "erp.order.search.json"));

    const error = catchValidationError(() => {
      validateInput(contract, { start_date: "2026-11-01", end_date: "2026-11-22", page_size: 0 });
    });

    expect(error.details["field"]).toBe("page_size");
    expect(error.details["capability_id"]).toBe("erp.order.search");
    // 对应 Python 的 raise ... from exc
    expect(error.cause).toBeDefined();
    expect((error.cause as { keyword?: string }).keyword).toBe("minimum");
  });

  it("多余字段会被拒绝（additionalProperties: false）", () => {
    const contract = loadContract(join(EXAMPLES, "erp.order.search.json"));

    const error = catchValidationError(() => {
      validateInput(contract, {
        start_date: "2026-11-01",
        end_date: "2026-11-22",
        subject_id: "U-1002",
      });
    });

    expect(error.details["field"]).toBe("<root>");
  });

  it("D-01 入参的 format: date 不校验（与 Python 版一致）", () => {
    // erp 的 start_date / end_date 声明了 format: date。迁移期不加载 ajv-formats，
    // 因此"不是日期"只会在适配器的业务校验里被拒，而不是 schema 层。
    const contract = loadContract(join(EXAMPLES, "erp.order.search.json"));

    expect(() => {
      validateInput(contract, { start_date: "不是日期", end_date: "2026-11-22" });
    }).not.toThrow();
  });

  it("合法入参不抛错", () => {
    const contract = loadContract(join(EXAMPLES, "crm.customer.update_note.json"));

    expect(() => {
      validateInput(contract, { customer_id: "C-1001", note: "跟进", expected_version: 3 });
    }).not.toThrow();
  });

  it("多次调用复用同一个预编译校验器，结果稳定", () => {
    const contract = loadContract(join(EXAMPLES, "erp.order.search.json"));
    const params = { start_date: "2026-11-01", end_date: "2026-11-22" };

    validateInput(contract, params);
    validateInput(contract, params);
    expect(() => {
      validateInput(contract, { start_date: "2026-11-01" });
    }).toThrow(ValidationError);
    validateInput(contract, params);
  });
});

describe("compile_input_schema", () => {
  it("同一份 schema 编译两次不会因 $id 冲突报错", () => {
    // 入参 schema 可能带 $id；同一个 Ajv 实例重复编译同一个 $id 会抛 "already exists"，
    // 所以 compileInputValidator 每次新建 Ajv 实例。
    const data = readExample("crm.customer.update_note.json");
    asObject(data["input_schema"])["$id"] = "https://portico.dev/schemas/test-input.json";
    const first = new CapabilityContract(data);
    const second = new CapabilityContract(structuredClone(data));

    expect(() => {
      validateInput(first, { customer_id: "C-1001", note: "x", expected_version: 1 });
      validateInput(second, { customer_id: "C-1001", note: "x", expected_version: 1 });
    }).not.toThrow();
  });
});
