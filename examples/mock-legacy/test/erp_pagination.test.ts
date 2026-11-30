/**
 * erp.order.search 翻页游标。
 *
 * 翻页本身不难，难的是不让游标变成一条新的越权通道。这里每条断言对应一种
 * "看起来只是翻页"、实际上会破坏数据隔离或结果一致性的用法：
 *
 *     - 换人用别人的游标
 *     - 翻到一半换查询条件，把两次不同查询的结果拼在一起
 *     - 篡改或伪造游标
 *
 * 对应 poc-python-final:poc/tests/test_erp_pagination.py（12 项，其中参数化 4 例）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  AdapterRegistry,
  Auditor,
  ExecutionContext,
  LocalGateway,
  ValidationError,
  memoryEvents,
} from "@portico/runtime";
import type { Actor, InvocationResult } from "@portico/runtime";

import { MockCrmAdapter } from "../src/crm.ts";
import { MockErpAdapter } from "../src/erp.ts";
import { NOV_RANGE, REPO_ROOT, makeRegistry, makeWorld } from "./fixtures.ts";

interface Row {
  readonly order_id: string;
  readonly region: string;
}

interface Page {
  readonly rows: Row[];
  readonly total: number;
  readonly next_cursor: string | null;
}

function pageOf(result: InvocationResult): Page {
  return result.result as unknown as Page;
}

const MAX_PAGES = 50;

/** 与 erp.ts 的 CURSOR_ERROR 同一句的特征片段（不 import，避免把实现细节暴露给测试）。 */
const CURSOR_ERROR_FRAGMENT = "游标无效或与本次查询条件不匹配";

/**
 * 逐页取完，返回 (全部行, 每页的原始 payload)。
 * 设上限防止游标实现出错时死循环。
 */
async function walk(
  gateway: LocalGateway,
  actor: Actor,
  params: Record<string, unknown>,
  pageSize: number,
): Promise<{ rows: Row[]; pages: Page[] }> {
  const rows: Row[] = [];
  const pages: Page[] = [];
  let cursor: string | null = null;

  for (let index = 0; index < MAX_PAGES; index += 1) {
    const call: Record<string, unknown> = { ...params, page_size: pageSize };
    if (cursor !== null) {
      call["cursor"] = cursor;
    }
    const payload = pageOf(await gateway.invoke(actor, "erp.order.search", call));
    pages.push(payload);
    rows.push(...payload.rows);
    cursor = payload.next_cursor;
    if (cursor === null) {
      return { rows, pages };
    }
  }

  throw new Error("翻页超过 50 页仍未结束，游标没有向前推进");
}

describe("test_erp_pagination.py", () => {
  it("test_paging_returns_every_row_exactly_once", async () => {
    // 小页长逐页取完，结果必须与一次性取全完全一致：不漏、不重、顺序稳定。
    const { gateway, actorSouth } = makeWorld();

    const full = pageOf(
      await gateway.invoke(actorSouth, "erp.order.search", { ...NOV_RANGE, page_size: 100 }),
    );
    expect(full.next_cursor, "测试数据应能一页取全，否则基准本身不可信").toBeNull();

    const { rows, pages } = await walk(gateway, actorSouth, NOV_RANGE, 7);

    const ids = rows.map((row) => row.order_id);
    expect(new Set(ids).size, "翻页出现重复行").toBe(ids.length);
    expect(ids, "翻页结果与一次性取全不一致").toEqual(full.rows.map((row) => row.order_id));
    expect(pages.length, "页长 7 时应当产生多页，否则没有测到翻页").toBeGreaterThan(1);
    expect(new Set(pages.map((page) => page.total)), "total 必须是范围内总数，不随页变化").toEqual(
      new Set([full.total]),
    );
    expect(new Set(rows.map((row) => row.region)), "翻页过程中不得出现范围外数据").toEqual(
      new Set(["south-china"]),
    );
  });

  it("test_exact_fit_last_page_has_no_cursor", async () => {
    // 总数恰好等于页长时不应返回指向空页的游标。
    const { gateway, actorSouth } = makeWorld();

    const total = pageOf(
      await gateway.invoke(actorSouth, "erp.order.search", { ...NOV_RANGE, page_size: 100 }),
    ).total;
    const payload = pageOf(
      await gateway.invoke(actorSouth, "erp.order.search", { ...NOV_RANGE, page_size: total }),
    );

    expect(payload.rows).toHaveLength(total);
    expect(payload.next_cursor).toBeNull();
  });

  it("test_page_size_may_change_between_pages", async () => {
    // page_size 不参与绑定：keyset 游标与页长无关，改页长不应被拒。
    const { gateway, actorSouth } = makeWorld();

    const first = pageOf(
      await gateway.invoke(actorSouth, "erp.order.search", { ...NOV_RANGE, page_size: 5 }),
    );
    const second = pageOf(
      await gateway.invoke(actorSouth, "erp.order.search", {
        ...NOV_RANGE,
        page_size: 9,
        cursor: first.next_cursor,
      }),
    );

    const firstIds = new Set(first.rows.map((row) => row.order_id));
    expect(second.rows.some((row) => firstIds.has(row.order_id))).toBe(false);
    expect(second.rows).toHaveLength(9);
  });

  it("test_cursor_cannot_be_used_by_another_employee", async () => {
    // 华北销售拿到华南销售的游标：必须拒绝，而不是"接着翻"自己的数据或别人的数据。
    const { gateway, actorSouth, actorNorth } = makeWorld();

    const cursor = pageOf(
      await gateway.invoke(actorSouth, "erp.order.search", { ...NOV_RANGE, page_size: 5 }),
    ).next_cursor;
    expect(cursor).not.toBeNull();

    await expect(
      gateway.invoke(actorNorth, "erp.order.search", {
        ...NOV_RANGE,
        page_size: 5,
        cursor,
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  const changedConditions: [string, Record<string, string>][] = [
    ["start_date", { start_date: "2026-11-02" }],
    ["end_date", { end_date: "2026-11-21" }],
    ["status", { status: "paid" }],
    ["region", { region: "south-china" }],
  ];

  it.each(changedConditions)(
    "test_cursor_is_bound_to_query_conditions[%s]",
    async (_label, changed) => {
      // 翻到一半换条件，会把两次不同查询的结果拼在一起，并让 total 失去意义。
      // region 这一条尤其要注意：从"不传 region"改成"传自己有权的 region"，
      // 看起来没变，但查询语义已经不同，同样必须从第一页重查。
      const { gateway, actorSouth } = makeWorld();

      const cursor = pageOf(
        await gateway.invoke(actorSouth, "erp.order.search", { ...NOV_RANGE, page_size: 5 }),
      ).next_cursor;
      // 先确认游标真的是个字符串（not.toBeNull() 对 undefined 也放行），
      // 否则下面拿空游标去调，会因为"没有游标"而报别的错，用例看着绿其实没测到绑定。
      expect(cursor).toEqual(expect.any(String));

      const error = await gateway
        .invoke(actorSouth, "erp.order.search", {
          ...NOV_RANGE,
          ...changed,
          page_size: 5,
          cursor,
        })
        .catch((cause: unknown) => cause);

      expect(error).toBeInstanceOf(ValidationError);
      // 必须是"游标与条件不匹配"，不是别的校验失败（例如 page_size 越界）
      expect((error as Error).message).toContain(CURSOR_ERROR_FRAGMENT);
    },
  );

  it("test_tampered_cursor_is_rejected", async () => {
    const { gateway, actorSouth } = makeWorld();

    const cursor = pageOf(
      await gateway.invoke(actorSouth, "erp.order.search", { ...NOV_RANGE, page_size: 5 }),
    ).next_cursor;
    expect(cursor).toEqual(expect.any(String));

    const [body = "", signature = ""] = String(cursor).split(".");
    const flipped = `${body.startsWith("A") ? "B" : "A"}${body.slice(1)}`;

    for (const forged of [`${flipped}.${signature}`, `${body}.${"A".repeat(signature.length)}`]) {
      const error = await gateway
        .invoke(actorSouth, "erp.order.search", {
          ...NOV_RANGE,
          page_size: 5,
          cursor: forged,
        })
        .catch((cause: unknown) => cause);

      expect(error).toBeInstanceOf(ValidationError);
      expect((error as Error).message).toContain(CURSOR_ERROR_FRAGMENT);
    }
  });

  it("test_cursor_signed_by_another_instance_is_rejected", async () => {
    // 密钥不同的实例签出的游标不被接受：说明签名真的在起作用，而不是格式对就放行。
    const { gateway, actorSouth, registry } = makeWorld();

    const otherAdapters = new AdapterRegistry();
    otherAdapters.register(new MockErpAdapter({ cursorKey: Buffer.from("another-instance-key") }));
    otherAdapters.register(new MockCrmAdapter());
    const other = new LocalGateway(registry, otherAdapters, new Auditor());

    const foreign = pageOf(
      await other.invoke(actorSouth, "erp.order.search", { ...NOV_RANGE, page_size: 5 }),
    ).next_cursor;
    expect(foreign).toEqual(expect.any(String));

    const error = await gateway
      .invoke(actorSouth, "erp.order.search", {
        ...NOV_RANGE,
        page_size: 5,
        cursor: foreign,
      })
      .catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ValidationError);
    expect((error as Error).message).toContain(CURSOR_ERROR_FRAGMENT);
  });

  it("test_malformed_cursor_is_rejected_by_schema", async () => {
    // 格式都不对的游标在入参校验阶段就被拦下，根本不会到达适配器。
    // 与上面几条的区别：这里的 message 来自 Ajv，**不能**是 CURSOR_ERROR——
    // 一旦变成 CURSOR_ERROR，说明游标已经穿过 schema 到了适配器，那条防线就漏了。
    const { gateway, actorSouth, erp } = makeWorld();
    const before = erp.upstreamCalls;
    const auditBefore = memoryEvents(gateway.auditor).length;

    const error = await gateway
      .invoke(actorSouth, "erp.order.search", { ...NOV_RANGE, cursor: "not a cursor!" })
      .catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ValidationError);
    expect((error as Error).message).not.toContain(CURSOR_ERROR_FRAGMENT);
    expect(erp.upstreamCalls).toBe(before);
    // 翻转（持久化设计 §2 P3）：入参校验失败现在**要**审计。原来这里断言
    // "审计条数不变"，对应的是 Python 版的已知缺口②；补上之后应当是 +1，
    // 且那条审计的 reason 是 VALIDATION_ERROR、decision 是 deny。
    const after = memoryEvents(gateway.auditor);
    expect(after.length).toBe(auditBefore + 1);
    expect(after.at(-1)?.reason).toBe("VALIDATION_ERROR");
    expect(after.at(-1)?.decision).toBe("deny");
  });

  it("test_rejected_cursor_is_audited", async () => {
    // 被拒的游标要留痕：有人拿别人的游标来试，正是审计要发现的事。
    const { gateway, actorSouth, actorNorth } = makeWorld();

    const cursor = pageOf(
      await gateway.invoke(actorSouth, "erp.order.search", { ...NOV_RANGE, page_size: 5 }),
    ).next_cursor;

    await expect(
      gateway.invoke(actorNorth, "erp.order.search", { ...NOV_RANGE, page_size: 5, cursor }),
    ).rejects.toBeInstanceOf(ValidationError);

    const last = memoryEvents(gateway.auditor).at(-1);
    expect(last?.actorId).toBe(actorNorth.subjectId);
    expect(last?.capabilityId).toBe("erp.order.search");
    expect(last?.resultStatus).toBe("failed");
    expect(last?.reason).toBe("VALIDATION_ERROR");
  });
});

/**
 * 从 tools/golden/expected.json 取一条向量的期望值。
 *
 * 常量不再手抄：期望值由 tools/golden/generate.py 从 tag poc-python-final 上的
 * mock_erp.py 原文重算，改向量只需维护那一份数据。
 */
interface GoldenVector {
  readonly name: string;
  readonly cursor_key: string;
  readonly next_cursor: string;
  readonly total: number;
  readonly row_count: number;
  readonly last_order_id: string | null;
  readonly regions: string[];
}

function golden(name: string): GoldenVector {
  const document = JSON.parse(
    readFileSync(join(REPO_ROOT, "tools", "golden", "expected.json"), "utf8"),
  ) as { vectors: GoldenVector[] };
  const vector = document.vectors.find((candidate) => candidate.name === name);
  if (vector === undefined) {
    throw new Error(`expected.json 里没有向量：${name}`);
  }
  return vector;
}

describe("跨语言黄金向量", () => {
  it("同一 cursor_key、同一 actor 与查询条件下，TS 生成的游标与 Python 逐字节相同", async () => {
    // 期望值来自 tools/golden/expected.json（由 generate.py 从 tag 上的原文重算）：
    //   MockErpAdapter(cursor_key=b"portico-golden-cursor-key-33bytes")
    //   actor = U-1001 / org-demo / region=south-china
    //   params = {start_date:2026-11-01, end_date:2026-11-22, page_size:5, status:paid}
    // 覆盖了四处容易偏的地方：绑定摘要的规范化 JSON、游标体的键序与紧凑分隔符、
    // base64url 不带填充，以及签名截断到前 16 字节。
    const expected = golden("status_paid_page5");
    const GOLDEN_CURSOR = expected.next_cursor;
    const GOLDEN_CURSOR_KEY = expected.cursor_key;

    const { actorSouth } = makeWorld();
    const registry = makeRegistry();
    const adapters = new AdapterRegistry();
    adapters.register(new MockErpAdapter({ cursorKey: Buffer.from(GOLDEN_CURSOR_KEY) }));
    adapters.register(new MockCrmAdapter());
    const gateway = new LocalGateway(registry, adapters, new Auditor());

    const page = pageOf(
      await gateway.invoke(actorSouth, "erp.order.search", {
        start_date: "2026-11-01",
        end_date: "2026-11-22",
        page_size: 5,
        status: "paid",
      }),
    );

    // 一并比对 total / 行数 / 末行，避免"游标对上了但数据不对"
    expect(page.total).toBe(expected.total);
    expect(page.rows).toHaveLength(expected.row_count);
    expect(page.rows.at(-1)?.order_id).toBe(expected.last_order_id);
    expect(page.next_cursor).toBe(GOLDEN_CURSOR);
  });

  it("非 ASCII 的区域名同样逐字节一致（区域集合的排序与编码）", async () => {
    // 这一次的绑定材料里 regions 是 ["south-china","中区","华东"]：
    //   - 排序必须按 Unicode 码点（Python 的 sorted），JS 默认 sort 比 UTF-16 码元；
    //   - 序列化必须不转义非 ASCII（ensure_ascii=False）。
    // 期望值同样来自 expected.json。
    const expected = golden("bmp_regions_page5");
    const GOLDEN_CURSOR = expected.next_cursor;

    const { actorSouth } = makeWorld();

    // 直连适配器：网关只会按主体范围过滤，造不出多区域的主体
    const adapter = new MockErpAdapter({ cursorKey: Buffer.from(expected.cursor_key) });
    const ctx = new ExecutionContext({
      actor: actorSouth,
      contract: null,
      params: { start_date: "2026-11-01", end_date: "2026-11-22", page_size: 5 },
      dataScope: { region: new Set(expected.regions) },
      idempotencyKey: null,
      traceId: "trc_test",
      deadlineMs: 5000,
      signal: new AbortController().signal,
    });

    const page = (await adapter.execute(ctx)) as unknown as Page;

    expect(page.total).toBe(expected.total);
    expect(page.rows).toHaveLength(expected.row_count);
    expect(page.next_cursor).toBe(GOLDEN_CURSOR);
  });

  it("增补平面字符参与区域排序时仍与 Python 一致（码点序，不是 UTF-16 码元序）", async () => {
    // 上一条向量里的中/华都是 BMP 字符：UTF-16 码元序与码点序在这里完全一致，
    // 所以它**区分不出**"默认 sort()"与"码点排序"（第 5 轮评审 §2 a）。
    // 这一条用 U+FF5E（～）与 U+1F600（😀）：
    //   码点序：U+FF5E(65374) < U+1F600(128512) → ["south-china","～","😀"]
    //   UTF-16 码元序：😀 的高位代理 0xD83D(55357) < 0xFF5E(65374) → 顺序反过来
    // 期望值来自 expected.json。
    const expected = golden("astral_regions_page5");
    const GOLDEN_CURSOR = expected.next_cursor;

    const { actorSouth } = makeWorld();
    const adapter = new MockErpAdapter({ cursorKey: Buffer.from(expected.cursor_key) });
    const ctx = new ExecutionContext({
      actor: actorSouth,
      contract: null,
      params: { start_date: "2026-11-01", end_date: "2026-11-22", page_size: 5 },
      dataScope: { region: new Set(["south-china", "～", "\u{1F600}"]) },
      idempotencyKey: null,
      traceId: "trc_test",
      deadlineMs: 5000,
      signal: new AbortController().signal,
    });

    const page = (await adapter.execute(ctx)) as unknown as Page;

    expect(page.total).toBe(expected.total);
    expect(page.next_cursor).toBe(GOLDEN_CURSOR);
  });
});
