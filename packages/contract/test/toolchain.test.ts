// 占位测试：只验证工具链可用（TS + Vitest + Ajv 2020-12 方言），
// 第 2 步移植 test_contract.py 时整体替换。
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";

import { PACKAGE_ID } from "../src/index.ts";

describe("contract 包工具链", () => {
  it("包入口可以被解析", () => {
    expect(PACKAGE_ID).toBe("@portico/contract");
  });

  it("Ajv 用 2020-12 方言编译并校验 schema", () => {
    const ajv = new Ajv2020({ allErrors: true, strict: true });
    const validate = ajv.compile({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      required: ["capability_id"],
      additionalProperties: false,
      properties: {
        capability_id: { type: "string", minLength: 1 },
      },
    });

    expect(validate({ capability_id: "erp.order.search" })).toBe(true);
    expect(validate({})).toBe(false);
  });
});
