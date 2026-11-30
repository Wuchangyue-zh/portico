/**
 * 黄金向量：TS 版翻页游标必须与 Python 参考实现逐字节一致。
 *
 * 期望值不写在这里，也不手抄：来自 `tools/golden/expected.json`，由
 * `tools/golden/generate.py` 从附注 tag `poc-python-final` 上的
 * `mock_erp.py` 原文重算出来。这样"期望值从哪来"是可执行的，而不是一句注释；
 * 改向量也只需维护一份数据。
 *
 * 复现方法见 `tools/golden/README.md`；CI 的 `golden-vectors` job（手动触发）
 * 会重算并与 expected.json 做 diff。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { ExecutionContext } from "@portico/runtime";

import { MockErpAdapter } from "../src/erp.ts";
import { REPO_ROOT, makeWorld } from "./fixtures.ts";

const GOLDEN_DIR = join(REPO_ROOT, "tools", "golden");
const EXPECTED_PATH = join(GOLDEN_DIR, "expected.json");

interface GoldenVector {
  readonly name: string;
  readonly description: string;
  readonly cursor_key: string;
  readonly regions: string[];
  readonly params: Record<string, unknown>;
  readonly total: number;
  readonly row_count: number;
  readonly last_order_id: string | null;
  readonly next_cursor: string | null;
}

interface GoldenDocument {
  readonly generated_from: string;
  readonly note: string;
  readonly vectors: GoldenVector[];
}

function readExpected(): GoldenDocument {
  return JSON.parse(readFileSync(EXPECTED_PATH, "utf8")) as GoldenDocument;
}

interface Page {
  readonly rows: { readonly order_id: string }[];
  readonly total: number;
  readonly next_cursor: string | null;
}

describe("黄金向量（数据来自 tools/golden/expected.json）", () => {
  const document = readExpected();

  it("expected.json 结构合法：4 条向量，来源标注指向 tag", () => {
    expect(document.generated_from).toBe(
      "poc-python-final:poc/src/portico_poc/adapters/mock_erp.py",
    );
    expect(document.vectors.map((vector) => vector.name)).toEqual([
      "south_only_page5",
      "status_paid_page5",
      "bmp_regions_page5",
      "astral_regions_page5",
    ]);
  });

  it.each(readExpected().vectors.map((vector) => [vector.name, vector] as const))(
    "%s：TS 重算结果与 expected.json 逐字段一致",
    async (name, vector) => {
      const { actorSouth } = makeWorld();
      const adapter = new MockErpAdapter({ cursorKey: Buffer.from(vector.cursor_key) });
      const ctx = new ExecutionContext({
        actor: actorSouth,
        contract: null,
        params: vector.params,
        dataScope: { region: new Set(vector.regions) },
        idempotencyKey: null,
        traceId: "trc_test",
        deadlineMs: 5000,
        signal: new AbortController().signal,
      });

      const page = (await adapter.execute(ctx)) as unknown as Page;

      expect(page.total, `${name} 的 total`).toBe(vector.total);
      expect(page.rows, `${name} 的行数`).toHaveLength(vector.row_count);
      expect(page.rows.at(-1)?.order_id, `${name} 的末行`).toBe(vector.last_order_id);
      // 逐字节相等：这是整条链（绑定摘要的规范化 JSON、游标体键序、base64url
      // 无填充、签名截断 16 字节）一次性的断言
      expect(page.next_cursor, `${name} 的 next_cursor`).toBe(vector.next_cursor);
    },
  );

  it("增补平面字符那条确实能区分码点序与 UTF-16 码元序", () => {
    // 若某天有人把 compareCodePoints 换成默认 sort()，上面那条会红。
    // 这里额外把"为什么它能区分"固定下来：两种序在这个输入上给出不同结果。
    const astral = document.vectors.find((vector) => vector.name === "astral_regions_page5");
    expect(astral).toBeDefined();
    const regions = astral?.regions ?? [];
    expect(regions).toContain("～");
    expect(regions).toContain("\u{1F600}");

    const byCodePoint = [...regions].sort((left, right) => {
      const a = Array.from(left).map((char) => char.codePointAt(0) ?? 0);
      const b = Array.from(right).map((char) => char.codePointAt(0) ?? 0);
      for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
        const difference = (a[index] ?? 0) - (b[index] ?? 0);
        if (difference !== 0) {
          return difference;
        }
      }
      return a.length - b.length;
    });
    const byCodeUnit = [...regions].sort();

    expect(byCodePoint).not.toEqual(byCodeUnit);
  });
});
