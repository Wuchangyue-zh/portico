/**
 * §17 M-2 补强：gateway.ts 里**每一个 throw** 都必须先留下审计出口标记。
 *
 * audit-exits.test.ts 只核对"已经标了 `// EXIT:n` 的出口都有场景"。它管不到另一半：
 * 有人新增一个 throw 却忘了写审计、也没标 EXIT。那种出口不在标记列表里，
 * 对照表照样全绿。这条测试补的就是这一半：
 *
 *   对每个 throw，从它往上找到"上一个 throw 或所在方法的开头"，这段之间必须
 *   出现 `// EXIT:n`。找不到就必须在 EXEMPT 里登记理由，否则失败。
 *
 * 同时反向检查 EXEMPT 里没有过期条目，免得豁免清单悄悄变成白名单。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const SOURCE_LINES = readFileSync(join(import.meta.dirname, "..", "src", "gateway.ts"), "utf8").split(
  /\r?\n/,
);

/** 类成员方法的声明行：两格缩进，可带 async，方法名可带 #。 */
const METHOD_HEADER = /^ {2}(?:async )?(#?[A-Za-z_]\w*)\(/;
const EXIT_MARKER = /\/\/ EXIT:\d+/;
const THROW_STATEMENT = /\bthrow\b/;

interface Exemption {
  readonly method: string;
  /** throw 所在行去掉首尾空白后的前缀。 */
  readonly startsWith: string;
  readonly why: string;
}

/** 不需要自己写审计的 throw。新增条目必须写清理由，并经评审。 */
const EXEMPT: readonly Exemption[] = [
  {
    method: "invoke",
    startsWith: 'throw new ValidationError("写操作缺少幂等键")',
    why: "类型收窄用的不可达分支：缺键在 EXIT:2 已经审计并拒绝",
  },
  {
    method: "#runWithTimeout",
    startsWith: "throw",
    why: "内部工具函数：调用方 #invokeRead / #invokeWrite 在 catch 里写审计（EXIT:5/9/10/11）",
  },
  {
    method: "#auditOutcomeOrFail",
    startsWith: "throw new AuditUnavailable",
    why: "这就是审计写不进去的出口，无法再写审计；行为由 gateway-persistence.test.ts 的 C-3 覆盖",
  },
];

interface ThrowSite {
  readonly line: number;
  readonly method: string;
  readonly text: string;
  readonly hasMarker: boolean;
}

function isComment(trimmed: string): boolean {
  return trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*");
}

function collectThrowSites(lines: readonly string[]): ThrowSite[] {
  const sites: ThrowSite[] = [];
  let method = "<module>";
  let boundary = 0;

  lines.forEach((raw, index) => {
    const header = METHOD_HEADER.exec(raw);
    if (header !== null) {
      method = header[1] ?? "<unknown>";
      boundary = index;
      return;
    }
    const trimmed = raw.trim();
    if (isComment(trimmed) || !THROW_STATEMENT.test(trimmed)) {
      return;
    }
    const between = lines.slice(boundary + 1, index);
    sites.push({
      line: index + 1,
      method,
      text: trimmed,
      hasMarker: between.some((line) => EXIT_MARKER.test(line)),
    });
    boundary = index;
  });

  return sites;
}

function exemptionFor(site: ThrowSite): Exemption | undefined {
  return EXEMPT.find(
    (entry) => entry.method === site.method && site.text.startsWith(entry.startsWith),
  );
}

describe("§17 M-2：gateway.ts 的每个 throw 都先写审计", () => {
  const sites = collectThrowSites(SOURCE_LINES);

  it("扫描确实找到了 throw（防止正则失效后整条测试空转）", () => {
    expect(sites.length).toBeGreaterThanOrEqual(25);
  });

  it("没有标记、也没有登记豁免的 throw 数量为 0", () => {
    const unaudited = sites
      .filter((site) => !site.hasMarker && exemptionFor(site) === undefined)
      .map((site) => `gateway.ts:${String(site.line)} [${site.method}] ${site.text}`);
    expect(unaudited).toEqual([]);
  });

  it("豁免清单里的每一条都还在用（不留过期条目）", () => {
    const unused = EXEMPT.filter(
      (entry) =>
        !sites.some(
          (site) =>
            !site.hasMarker &&
            site.method === entry.method &&
            site.text.startsWith(entry.startsWith),
        ),
    ).map((entry) => `${entry.method}: ${entry.startsWith}`);
    expect(unused).toEqual([]);
  });

  it("扫描规则本身能抓到漏网的 throw（反向用例）", () => {
    const fake = [
      "  async invoke(actor) {",
      "    // EXIT:1",
      "    await this.#auditDeny();",
      "    throw new Forbidden(\"a\");",
      "    if (x) {",
      "      throw new Forbidden(\"b\");",
      "    }",
      "  }",
    ];
    const found = collectThrowSites(fake);
    expect(found.map((site) => site.hasMarker)).toEqual([true, false]);
  });
});
