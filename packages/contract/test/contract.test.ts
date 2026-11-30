/**
 * 契约层测试：schema 能不能真的拦住错误声明。
 *
 * 只测试"正确的东西能通过"是没用的——真正的价值在于拦住那些看起来合理、
 * 实际上会让权限体系失效的声明。下面每一条都对应一个曾经被写松过的角度。
 *
 * 对应 poc-python-final:poc/tests/test_contract.py（30 项）。测试名与 Python 版逐一对应。
 *
 * 关于命名：pytest 把参数化用例渲染成 `test_xxx[case]` 一个字符串；Vitest 把
 * describe 与 it 两级拼起来，等价的名字是
 *   `test_contract.py > test_invalid_documents_are_rejected > 纯读能力声明了副作用`。
 * 两者形式不同、对应关系一一相同，评审时按 case 名对照即可。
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

  /**
   * 路径黄金测试（D-10）：22 个用例逐一断言 violations 的 path 列表，顺序也算。
   *
   * 期望值不是手抄的：用 Python 的 jsonschema 对同一批变更跑
   * `sorted(iter_errors(...), key=lambda e: list(e.path))`，再取
   * `"/".join(path) or "<root>"`，把输出原样粘到这里。
   *
   * 当时的工作目录是 `poc/`，它已在第 6 步删除；参考实现保留在附注 tag
   * `poc-python-final` 上，从那里 `git worktree add` 出来即可重跑（命令见
   * `tools/golden/README.md` 的"复现"一节）。生成脚本只读参考实现与 specs/，
   * 没有改动它们。
   */
  const expectedPaths: Readonly<Record<string, readonly string[]>> = {
    "纯读能力声明了副作用": ["risk_level", "side_effect"],
    "写入但没声明幂等": ["<root>"],
    "不可幂等写入却不是高影响": ["risk_level"],
    "数据范围允许 fail-open": ["data_scope/fail_closed"],
    "无身份语义却处理敏感数据": ["data_classification"],
    "可信 Header 没说明防绕过": ["actor_propagation"],
    "deprecated 却没给迁移路径": ["<root>"],
    "capability_id 大小写混乱": ["capability_id"],
    "缺业务责任人联系方式": ["owner"],
    "字段名拼写错误": ["<root>"],
    "写入不记录最终状态": ["audit_policy/record_status"],
    "版本号不是 SemVer": ["version"],
    "超时超过上限": ["timeout_ms"],
    "输出数组未声明元素结构": ["output_schema/properties/tags"],
    "输出数组元素字段缺少说明": ["output_schema/properties/tags/items/properties/name"],
    "输出字段缺少 description": ["output_schema/properties/note_id"],
    "输出字段缺少 type": ["output_schema/properties/note_id"],
    "高影响能力暴露给 Code Mode": ["code_mode/exposed"],
    "写操作暴露给 Code Mode 却不限调用次数": ["code_mode"],
    "暴露给 Code Mode 却未声明结果可见性": ["code_mode"],
    "restricted 数据允许原样回传模型": ["code_mode/result_visibility"],
    "code_mode 字段拼写错误": ["code_mode"],
  };

  describe("test_invalid_documents_report_the_same_paths_as_python", () => {
    it.each(invalidCases)("%s", (caseName, mutate) => {
      const data = base();
      mutate(data);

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
      const expected = expectedPaths[caseName];
      if (expected === undefined) {
        throw new Error(`用例「${caseName}」缺少 Python 期望路径`);
      }

      // 连带断言违规数量：Ajv 的 if 附带错误如果漏过滤，这里会多出条目。
      expect(violations.map((violation) => violation.path)).toEqual(expected);
    });
  });

  it("D-10 多个多余键：Ajv 每个键报一条，Python 合并为一条", () => {
    // Python：1 条 "Additional properties are not allowed ('data_classifcation', 'timeout' ...)"，路径 <root>。
    // Ajv：每个多余键各报一条，路径同样是 <root>。只接受"数量不同、路径口径相同"这一处差异。
    const data = base();
    data["data_classifcation"] = "internal";
    data["timeout"] = 1;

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
    expect(violations.map((violation) => violation.path)).toEqual(["<root>", "<root>"]);
  });

  it("D-10 路径逐段反转义：JSON Pointer 的 ~1、~0 还原成 / 与 ~", () => {
    // 键名里带 "/" 或 "~" 时，Ajv 给出的是 "note~1id"、"note~0id"。不反转义的话，
    // 报错指不到真正的字段，契约评审只能靠猜。
    const data = base();
    const properties = asObject(asObject(data["output_schema"])["properties"]);
    properties["note/id"] = { type: "array", description: "缺少 items" };
    properties["note~id"] = { type: "string" };

    let thrown: unknown;
    try {
      validateContract(data);
    } catch (error) {
      thrown = error;
    }

    const violations = (thrown as InvalidContract).details["violations"] as { path: string }[];
    const paths = violations.map((violation) => violation.path);
    expect(paths).toContain("output_schema/properties/note/id");
    expect(paths).toContain("output_schema/properties/note~id");
  });

  it("D-10 数字段按数值排序：examples/9 排在 examples/10 前面", () => {
    // 按字符串排的话 "examples/10" 会排在 "examples/9" 之前。Python 的
    // sorted(iter_errors, key=lambda e: list(e.path)) 里数组下标是 int，所以 9 在前。
    const data = base();
    data["examples"] = Array.from({ length: 12 }, (_, index) => ({
      name: `case-${String(index)}`,
      input: {},
    }));
    const examples = data["examples"] as JsonObject[];
    delete examples[9]?.["name"];
    delete examples[10]?.["name"];

    let thrown: unknown;
    try {
      validateContract(data);
    } catch (error) {
      thrown = error;
    }

    const violations = (thrown as InvalidContract).details["violations"] as { path: string }[];
    expect(violations.map((violation) => violation.path)).toEqual(["examples/9", "examples/10"]);
  });

  it("C3-4 纯数字的对象键名按码点排序（父节点是对象，不是数组）", () => {
    // 关键区别：Python 的 e.path 里，数组下标是 int（按数值比），对象键是 str（按码点比）。
    // 只看段本身是不是数字，会把对象键 "9"、"10" 也当成下标，得出相反的次序。
    // 期望值由本机 jsonschema 生成：对象键 "10" < "9"（'1' < '9'）。
    const data = base();
    const properties = asObject(asObject(data["output_schema"])["properties"]);
    properties["9"] = { type: "array", description: "缺 items" };
    properties["10"] = { type: "array", description: "缺 items" };

    let thrown: unknown;
    try {
      validateContract(data);
    } catch (error) {
      thrown = error;
    }

    const violations = (thrown as InvalidContract).details["violations"] as { path: string }[];
    expect(violations.map((violation) => violation.path)).toEqual([
      "output_schema/properties/10",
      "output_schema/properties/9",
    ]);
  });

  it("C3-4 字面键名 a~1b 反转义后仍是 a~1b（必须先 ~1 再 ~0）", () => {
    // 数据里的键名 "a~1b" 在 JSON Pointer 里是 "a~01b"。若先还原 ~0 再还原 ~1，
    // "a~01b" 会变成 "a/b"，两个不同的字段就撞到一起了。
    const data = base();
    const properties = asObject(asObject(data["output_schema"])["properties"]);
    properties["a/b"] = { type: "array", description: "缺 items" };
    properties["a~1b"] = { type: "array", description: "缺 items" };

    let thrown: unknown;
    try {
      validateContract(data);
    } catch (error) {
      thrown = error;
    }

    const violations = (thrown as InvalidContract).details["violations"] as { path: string }[];
    expect(violations.map((violation) => violation.path)).toEqual([
      "output_schema/properties/a/b",
      "output_schema/properties/a~1b",
    ]);
  });

  it("结构守卫：契约 schema 不得出现 anyOf / oneOf / not", () => {
    // validateContract 里只过滤了 Ajv 的 if 附带错误，前提是整份 schema 没有
    // anyOf / oneOf / not —— 这几类关键字（以及 dependentSchemas 之外的一些组合）
    // 会让 Ajv 产生与 jsonschema 不同数量的错误。schema 一旦引入它们，
    // D-10 的"违规数量等价"就不成立了，必须重新核对，所以这里硬性拦住。
    const schema: unknown = JSON.parse(
      readFileSync(join(REPO_ROOT, "specs", "capability.schema.json"), "utf8"),
    );
    const hits: string[] = [];

    const walk = (node: unknown, at: string): void => {
      if (Array.isArray(node)) {
        node.forEach((item, index) => {
          walk(item, `${at}[${String(index)}]`);
        });
        return;
      }
      if (node === null || typeof node !== "object") {
        return;
      }
      for (const [key, value] of Object.entries(node)) {
        if (key === "anyOf" || key === "oneOf" || key === "not") {
          hits.push(`${at}/${key}`);
        }
        walk(value, `${at}/${key}`);
      }
    };

    walk(schema, "$");
    expect(hits).toEqual([]);
  });

  it("结构守卫：契约 schema 对 input_schema 内部是开放的（D-12 的前提）", () => {
    // D-12 的取舍建立在"契约 schema 不检查 input_schema 里的关键字是否标准"这一点上：
    // 因为开放，Ajv strict 才有机会在注册期拦下 x-unit 这类未知关键字。
    // 哪天 specs/ 给 input_schema 加了 additionalProperties:false，这条会红，
    // 提醒我们重新核对 D-12 的说明与测试是否还成立。
    const schema = JSON.parse(
      readFileSync(join(REPO_ROOT, "specs", "capability.schema.json"), "utf8"),
    ) as {
      $defs: { jsonSchema: { additionalProperties?: unknown; properties: Record<string, unknown> } };
    };
    const jsonSchemaDef = schema.$defs.jsonSchema;

    expect(jsonSchemaDef.additionalProperties).toBeUndefined();
    // 只声明了这几个关键字，没有枚举 input_schema 的所有合法 key
    expect(Object.keys(jsonSchemaDef.properties).sort()).toEqual([
      "additionalProperties",
      "properties",
      "required",
      "type",
    ]);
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

  // ---- 访问器的 fail-closed：情况不明时必须炸，不能猜 ----

  it("requiresDataScope 字段缺失时抛错（不默认放行）", () => {
    // 对应 Python 的 KeyError。写成 Boolean(undefined) 会得到 false，
    // 等于把"没写"当成"不需要数据范围"，policy 与 registry 会直接放行。
    const data = base();
    delete asObject(data["permission"])["requires_data_scope"];

    const contract = new CapabilityContract(data);
    expect(() => contract.requiresDataScope).toThrow(TypeError);
  });

  it("requiresDataScope 不是布尔值时抛错", () => {
    const data = base();
    asObject(data["permission"])["requires_data_scope"] = "true";

    const contract = new CapabilityContract(data);
    expect(() => contract.requiresDataScope).toThrow(TypeError);
  });

  it("resultVisibility 已暴露但字段缺失时抛错", () => {
    const data = base();
    delete asObject(data["code_mode"])["result_visibility"];

    const contract = new CapabilityContract(data);
    expect(contract.codeModeExposed).toBe(true);
    expect(() => contract.resultVisibility).toThrow(TypeError);
  });

  it("resultVisibility 未暴露时返回 null（不适用，而不是缺失）", () => {
    const data = base();
    data["code_mode"] = { exposed: false };
    data["risk_level"] = "high_impact";
    delete asObject(data["code_mode"])["result_visibility"];

    const contract = new CapabilityContract(data);
    expect(contract.resultVisibility).toBeNull();
  });

  it("versionTuple 遇到不是三段数字的版本号时抛错", () => {
    // 悄悄补 0 会让 "1.0" 与 "1.0.0" 参与同一个比较，改变 latest 的选择结果。
    for (const version of ["1.0", "1.0.0-rc.1", "1.0.x", "1.0.0.0"]) {
      const data = base();
      data["version"] = version;

      const contract = new CapabilityContract(data);
      expect(() => contract.versionTuple, version).toThrow(TypeError);
    }
  });

  it("versionTuple 正常解析三段版本号", () => {
    expect(loadContract(join(EXAMPLES, "erp.order.search.json")).versionTuple).toEqual([1, 2, 0]);
  });

  // ---- D-08：深拷贝 + 深度冻结 ----

  it("D-08 修改调用方传入的原对象不影响契约", () => {
    // Python 的 dataclass(frozen=True) 只冻结字段绑定，raw 仍指向调用方传入的 dict；
    // TS 版构造时深拷贝，与调用方对象彻底脱钩。
    const data = base();
    const contract = new CapabilityContract(data);

    data["capability_id"] = "crm.customer.delete";
    asObject(data["permission"])["platform_permission"] = "crm.customer.delete";

    expect(contract.capabilityId).toBe("crm.customer.update_note");
    expect(contract.platformPermission).toBe("crm.customer.write");
  });

  it("D-08 修改 raw 与其内层都会抛错", () => {
    const contract = new CapabilityContract(base());

    expect(Object.isFrozen(contract.raw)).toBe(true);
    expect(Object.isFrozen(contract.raw["permission"])).toBe(true);

    expect(() => {
      (contract.raw as Record<string, unknown>)["status"] = "published";
    }).toThrow(TypeError);

    expect(() => {
      asObject(contract.raw["permission"] as JsonValue)["platform_permission"] = "crm.customer.delete";
    }).toThrow(TypeError);
  });

  it("D-08 summary() 返回的 input_schema 是冻结引用，修改会抛错", () => {
    const contract = loadContract(join(EXAMPLES, "erp.order.search.json"));
    const summary = contract.summary();

    expect(Object.isFrozen(summary.input_schema)).toBe(true);
    expect(() => {
      (summary.input_schema as Record<string, unknown>)["type"] = "array";
    }).toThrow(TypeError);
  });
});
