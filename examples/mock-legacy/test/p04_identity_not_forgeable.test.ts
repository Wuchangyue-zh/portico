/**
 * P04 阻断项（需要适配器的部分）：可信 actor 必须由网关建立，适配器只能用
 * ctx.actor / ctx.dataScope 做过滤，不能相信 params 里的任何身份字段。
 *
 * 纯身份/目录的用例在 packages/runtime/test/p04_identity_not_forgeable.test.ts。
 * 对应 poc-python-final:poc/tests/test_p04_identity_not_forgeable.py。
 */
import { describe, expect, it } from "vitest";

import { ExecutionContext, Forbidden, ValidationError } from "@portico/runtime";
import type { Actor } from "@portico/runtime";

import { NOV_RANGE, makeWorld } from "./fixtures.ts";

/**
 * 构造一个绕开 schema 校验的执行上下文，专门用来攻击适配器的第二层过滤。
 * contract 传 null：适配器不该依赖契约，只依赖 ctx 上的可信字段。
 */
function contextFor(
  actor: Actor,
  params: Record<string, unknown>,
  scope: Record<string, Iterable<string>>,
): ExecutionContext {
  return new ExecutionContext({
    actor,
    contract: null,
    params,
    dataScope: Object.fromEntries(
      Object.entries(scope).map(([dimension, values]) => [dimension, new Set(values)]),
    ),
    idempotencyKey: null,
    traceId: "trc_test",
    deadlineMs: 5000,
    signal: new AbortController().signal,
  });
}

interface Row {
  readonly region: string;
}

describe("test_p04_identity_not_forgeable.py", () => {
  it("test_revocation_takes_effect_immediately", async () => {
    // BR-004：撤销授权后，下一个请求就必须被拒——不用等令牌过期。
    // 这依赖一个设计决定：权限不写进令牌，每次从目录解析。
    const { directory, idp, gateway } = makeWorld();
    const token = idp.issue("U-1001");
    const actorBefore = idp.authenticate(token);
    await gateway.invoke(actorBefore, "erp.order.search", NOV_RANGE);

    directory.revoke("U-1001", "sales_south");

    // 同一个令牌，重新认证后权限已消失
    const actorAfter = idp.authenticate(token);
    expect(actorAfter.hasPermission("erp.order.read")).toBe(false);

    await expect(
      gateway.invoke(actorAfter, "erp.order.search", NOV_RANGE),
    ).rejects.toBeInstanceOf(Forbidden);
  });

  it("test_adapter_ignores_spoofed_actor_fields", async () => {
    // params 里塞伪造身份字段，不改变数据范围——过滤只认 ctx.actor / ctx.dataScope。
    const { erp, actorSouth } = makeWorld();

    const ctx = contextFor(
      actorSouth,
      {
        start_date: "2026-11-01",
        end_date: "2026-11-22",
        actor_id: "U-1002",
        subject_id: "U-1002",
        tenant_id: "other-org",
      },
      { region: ["south-china"] },
    );

    const payload = await erp.execute(ctx);
    const rows = payload["rows"] as Row[];
    expect(new Set(rows.map((row) => row.region))).toEqual(new Set(["south-china"]));
  });

  it("test_adapter_rejects_spoofed_region_even_if_policy_were_bypassed", async () => {
    // 即便网关策略被绕过，适配器自己也会拒绝越权区域——第二层是最后一道防线。
    const { erp, actorSouth } = makeWorld();

    const ctx = contextFor(
      actorSouth,
      { start_date: "2026-11-01", end_date: "2026-11-22", region: "north-china" },
      { region: ["south-china"] },
    );

    await expect(erp.execute(ctx)).rejects.toBeInstanceOf(Forbidden);
  });

  it("test_adapter_fails_closed_without_scope", async () => {
    // 适配器拿不到范围时必须拒绝，不能退化成"不过滤"。
    const { erp, actorSouth } = makeWorld();

    const ctx = contextFor(actorSouth, { start_date: "2026-11-01", end_date: "2026-11-22" }, {});

    await expect(erp.execute(ctx)).rejects.toBeInstanceOf(Forbidden);
  });

  it("test_unknown_extra_field_rejected_by_schema", async () => {
    // 模型生成的多余字段应在 schema 层被拒，而不是被静默忽略。
    const { gateway, actorSouth } = makeWorld();

    await expect(
      gateway.invoke(actorSouth, "erp.order.search", { ...NOV_RANGE, subject_id: "U-1002" }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  // ---- D-13：游标段的字符集 ----

  it("D-13 游标段必须是 base64url 字符集：同低字节的非 ASCII 字符会被拒", async () => {
    // 与令牌同一个问题：签名用 "ascii" 编码，'A' 与 'Ł'（U+0141）得到相同的签名输入。
    const { erp, actorSouth } = makeWorld();
    const base = { start_date: "2026-11-01", end_date: "2026-11-22", page_size: 5 };
    const first = await erp.execute(contextFor(actorSouth, base, { region: ["south-china"] }));
    const cursor = String(first["next_cursor"]);
    const [body = "", signature = ""] = cursor.split(".");

    const index = body.search(/[A-Za-z0-9]/);
    const ascii = body[index] ?? "A";
    const forgedBody = `${body.slice(0, index)}${String.fromCodePoint(0x100 + (ascii.codePointAt(0) ?? 0))}${body.slice(index + 1)}`;
    expect(Buffer.from(forgedBody, "ascii")).toEqual(Buffer.from(body, "ascii"));

    await expect(
      erp.execute(
        contextFor(actorSouth, { ...base, cursor: `${forgedBody}.${signature}` }, { region: ["south-china"] }),
      ),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("游标参数不是字符串时返回统一的 CURSOR_ERROR", async () => {
    // 原来 optionalText 在 try 外面，会抛出"参数类型错误：期望字符串"，
    // 让调用方能区分"类型不对"与"签名不对"。统一成同一句话。
    const { erp, actorSouth } = makeWorld();
    const base = { start_date: "2026-11-01", end_date: "2026-11-22", page_size: 5 };

    const error = await erp
      .execute(contextFor(actorSouth, { ...base, cursor: 12_345 }, { region: ["south-china"] }))
      .catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).details["field"]).toBe("cursor");
    expect((error as Error).message).toContain("游标无效或与本次查询条件不匹配");
  });
});
