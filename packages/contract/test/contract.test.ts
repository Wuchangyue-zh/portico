/**
 * 契约层测试：schema 能不能真的拦住错误声明。
 *
 * 只测试"正确的东西能通过"是没用的——真正的价值在于拦住那些看起来合理、
 * 实际上会让权限体系失效的声明。下面每一条都对应一个曾经被写松过的角度。
 *
 * 对应 poc/tests/test_contract.py（30 项）。测试名与 Python 版逐一对应；
 * 参数化用例用 it.each，id 格式与 pytest 一致（test_xxx[case]）。
 *
 * 未移植：test_registry_rejects_silent_overwrite —— 它依赖 CapabilityRegistry，
 * 而注册中心属于 @portico/runtime，安排在第 3 步，测试名保持不变。
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { CapabilityContract, InvalidContract, loadContract, validateContract } from "../src/index.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const EXAMPLES = join(REPO_ROOT, "specs", "examples");

interface JsonObject {
  [key: string]: JsonValue;
}
type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;

function asObject(value: JsonValue | undefined): JsonObject {
  return value as JsonObject;
}

/** 对应 Python 版的 _base()：每次重新读文件，等价于 copy.deepcopy 出来的干净副本。 */
function base(): JsonObject {
  return JSON.parse(
    readFileSync(join(EXAMPLES, "crm.customer.update_note.json"), "utf8"),
  ) as JsonObject;
}

describe("test_contract.py", () => {
  describe("test_shipped_examples_are_valid", () => {
    it.each([["erp.order.search.json"], ["crm.customer.update_note.json"]])("%s", (name) => {
      expect(() => loadContract(join(EXAMPLES, name))).not.toThrow();
    });
  });

  // 下面每个 case 都是"看起来合理、实际会让权限体系失效"的一份声明
  const invalidCases: [string, (draft: JsonObject) => void][] = [
    [
      "纯读能力声明了副作用",
      (draft) => {
        draft["risk_level"] = "read_only";
        draft["side_effect"] = "idempotent_write";
      },
    ],
    [
      "写入但没声明幂等",
      (draft) => {
        delete draft["idempotency"];
      },
    ],
    [
      "不可幂等写入却不是高影响",
      (draft) => {
        draft["side_effect"] = "non_idempotent_write";
      },
    ],
    [
      "数据范围允许 fail-open",
      (draft) => {
        asObject(draft["data_scope"])["fail_closed"] = false;
      },
    ],
    [
      "无身份语义却处理敏感数据",
      (draft) => {
        draft["actor_propagation"] = { mode: "none" };
      },
    ],
    [
      "可信 Header 没说明防绕过",
      (draft) => {
        draft["actor_propagation"] = {
          mode: "trusted_gateway_header",
          header_name: "X-User",
        };
      },
    ],
    [
      "deprecated 却没给迁移路径",
      (draft) => {
        draft["status"] = "deprecated";
      },
    ],
    [
      "capability_id 大小写混乱",
      (draft) => {
        draft["capability_id"] = "CRM.Customer.Update";
      },
    ],
    [
      "缺业务责任人联系方式",
      (draft) => {
        delete asObject(draft["owner"])["contact"];
      },
    ],
    [
      "字段名拼写错误",
      (draft) => {
        draft["data_classifcation"] = "internal";
      },
    ],
    [
      "写入不记录最终状态",
      (draft) => {
        asObject(draft["audit_policy"])["record_status"] = false;
      },
    ],
    [
      "版本号不是 SemVer",
      (draft) => {
        draft["version"] = "1.0";
      },
    ],
    [
      "超时超过上限",
      (draft) => {
        draft["timeout_ms"] = 999_999;
      },
    ],
    // ---- 出参结构：Code Mode 下模型按出参写代码，结构不全只能靠猜 ----
    [
      "输出数组未声明元素结构",
      (draft) => {
        asObject(asObject(draft["output_schema"])["properties"])["tags"] = {
          type: "array",
          description: "标签",
        };
      },
    ],
    [
      "输出数组元素字段缺少说明",
      (draft) => {
        asObject(asObject(draft["output_schema"])["properties"])["tags"] = {
          type: "array",
          description: "标签",
          items: { type: "object", properties: { name: { type: "string" } } },
        };
      },
    ],
    [
      "输出字段缺少 description",
      (draft) => {
        delete asObject(asObject(asObject(draft["output_schema"])["properties"])["note_id"])[
          "description"
        ];
      },
    ],
    [
      "输出字段缺少 type",
      (draft) => {
        delete asObject(asObject(asObject(draft["output_schema"])["properties"])["note_id"])["type"];
      },
    ],
    // ---- Code Mode：一段脚本是新的执行单元，不能让它绕开风险分级 ----
    [
      "高影响能力暴露给 Code Mode",
      (draft) => {
        draft["risk_level"] = "high_impact";
      },
    ],
    [
      "写操作暴露给 Code Mode 却不限调用次数",
      (draft) => {
        delete asObject(draft["code_mode"])["max_calls_per_execution"];
      },
    ],
    [
      "暴露给 Code Mode 却未声明结果可见性",
      (draft) => {
        delete asObject(draft["code_mode"])["result_visibility"];
      },
    ],
    [
      "restricted 数据允许原样回传模型",
      (draft) => {
        draft["data_classification"] = "restricted";
      },
    ],
    [
      "code_mode 字段拼写错误",
      (draft) => {
        asObject(draft["code_mode"])["max_call"] = 3;
      },
    ],
  ];

  describe("test_invalid_documents_are_rejected", () => {
    it.each(invalidCases)("%s", (_case, mutate) => {
      const data = base();
      mutate(data);

      expect(() => {
        validateContract(data);
      }).toThrow(InvalidContract);
    });
  });

  it("test_error_message_points_at_the_field", () => {
    // 报错必须指到具体字段，否则契约评审会变成猜谜。
    const data = base();
    asObject(data["data_scope"])["fail_closed"] = false;

    let thrown: unknown;
    try {
      validateContract(data);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(InvalidContract);
    const violations = (thrown as InvalidContract).details["violations"] as {
      path: string;
      message: string;
    }[];
    expect(violations.some((violation) => violation.path.includes("data_scope"))).toBe(true);
  });

  it("test_code_mode_is_opt_in", () => {
    // 没写 code_mode 的旧契约仍然合法，且默认不暴露——Code Mode 是显式开启的能力，不是默认行为。
    const data = base();
    delete data["code_mode"];
    validateContract(data);

    const contract = new CapabilityContract(data);
    expect(contract.codeModeExposed).toBe(false);
    expect(contract.maxCallsPerExecution).toBeNull();
    expect(contract.resultVisibility).toBeNull();
  });

  it("test_high_impact_may_declare_not_exposed", () => {
    // 高影响能力可以显式声明 exposed=false，规则只禁止暴露，不禁止声明。
    const data = base();
    data["risk_level"] = "high_impact";
    data["code_mode"] = { exposed: false };

    expect(() => {
      validateContract(data);
    }).not.toThrow();
  });

  it("test_shipped_examples_declare_code_mode", () => {
    const erp = loadContract(join(EXAMPLES, "erp.order.search.json"));
    const crm = loadContract(join(EXAMPLES, "crm.customer.update_note.json"));

    expect(erp.codeModeExposed).toBe(true);
    expect(erp.resultVisibility).toBe("sandbox_only");
    expect(crm.codeModeExposed).toBe(true);
    expect(crm.maxCallsPerExecution).toBe(5);
  });

  it("test_with_status_keeps_contract_immutable", () => {
    const original = loadContract(join(EXAMPLES, "erp.order.search.json"));
    const published = original.withStatus("published");

    expect(original.status).toBe("draft");
    expect(published.status).toBe("published");
    expect(published).toBeInstanceOf(CapabilityContract);
  });

  it("D-01 格式错误的日期不会被 schema 拦下（迁移期不校验 format，与 Python 版一致）", () => {
    // 偏差登记见迁移计划 §6 D-01 / D-06：Python 的 jsonschema 默认把 format 当注释，
    // TS 侧同样不加载 ajv-formats 并关闭 format 校验。日期格式由适配器做业务校验。
    const data = base();
    asObject(data["owner"])["business_reviewed_at"] = "不是日期";

    expect(() => {
      validateContract(data);
    }).not.toThrow();
  });
});
