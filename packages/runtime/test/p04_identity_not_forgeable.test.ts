/**
 * P04 阻断项：调用人身份必须端到端可信，且不可伪造（身份层部分）。
 *
 * 这里只放纯身份/目录的单元测试；依赖 mock ERP 适配器的用例在
 * examples/mock-legacy/test/p04_identity_not_forgeable.test.ts（同一批测试名）。
 * 对应 poc/tests/test_p04_identity_not_forgeable.py。
 */
import { describe, expect, it } from "vitest";

import { IdentityProvider, Unauthorized } from "../src/index.ts";
import { makeDirectory, makeIdp } from "./fixtures.ts";

function decodePayload(token: string): Record<string, unknown> {
  const payloadB64 = token.split(".")[1] ?? "";
  const json = Buffer.from(payloadB64, "base64url").toString("utf8");
  return JSON.parse(json) as Record<string, unknown>;
}

describe("test_p04_identity_not_forgeable.py", () => {
  it("test_tampered_token_rejected", () => {
    // 改一个字节的令牌必须被拒——签名是唯一防线。
    const idp = makeIdp();
    const token = idp.issue("U-1001");
    const [header, payload, signature] = token.split(".");
    const tail = (payload ?? "").endsWith("AAAA") ? "BBBB" : "AAAA";
    const forgedPayload = `${(payload ?? "").slice(0, -4)}${tail}`;
    const forged = `${header ?? ""}.${forgedPayload}.${signature ?? ""}`;

    expect(() => idp.authenticate(forged)).toThrow(Unauthorized);
  });

  it("test_token_signed_with_other_key_rejected", () => {
    // 用别的密钥签的令牌必须被拒。
    const directory = makeDirectory();
    const idp = new IdentityProvider(directory, "poc-only-not-a-real-key");
    const attacker = new IdentityProvider(directory, "attacker-key");
    const forged = attacker.issue("U-1001");

    expect(() => idp.authenticate(forged)).toThrow(Unauthorized);
  });

  it("test_expired_token_rejected", () => {
    const idp = makeIdp();
    const token = idp.issue("U-1001", { ttlS: -1 });

    expect(() => idp.authenticate(token)).toThrow(Unauthorized);
  });

  it("test_garbage_token_rejected", () => {
    const idp = makeIdp();

    for (const bad of ["", "abc", "a.b", "a.b.c.d"]) {
      expect(() => idp.authenticate(bad), bad).toThrow(Unauthorized);
    }
  });

  it("test_token_carries_no_permissions", () => {
    // 令牌里不应包含任何权限声明——只有身份与有效期。
    const idp = makeIdp();
    const payload = decodePayload(idp.issue("U-1001"));

    expect(Object.keys(payload).every((key) => ["sub", "org", "iat", "exp"].includes(key))).toBe(
      true,
    );
  });

  it("签名长度不等时直接判否（timingSafeEqual 会抛异常，必须先比长度）", () => {
    // 迁移计划 §5：比对前先确认长度一致，否则 timingSafeEqual 抛 RangeError，
    // 调用方拿到 500 而不是 401，攻击者据此可区分"签名错"与"服务出错"。
    const idp = makeIdp();
    const token = idp.issue("U-1001");
    const [header, payload] = token.split(".");

    expect(() => idp.authenticate(`${header ?? ""}.${payload ?? ""}.x`)).toThrow(Unauthorized);
    expect(() => idp.authenticate(`${header ?? ""}.${payload ?? ""}.`)).toThrow(Unauthorized);
  });

  it("令牌由目录重新解析权限（撤销立即生效）", () => {
    // 纯身份层：同一个令牌，两次认证之间的目录变更必须反映出来。
    const directory = makeDirectory();
    const idp = makeIdp(directory);

    expect(idp.authenticate(idp.issue("U-1001")).hasPermission("erp.order.read")).toBe(true);
    directory.revoke("U-1001", "sales_south");
    expect(idp.authenticate(idp.issue("U-1001")).hasPermission("erp.order.read")).toBe(false);
  });

  it("未登记的主体不签发令牌", () => {
    const idp = makeIdp();

    expect(() => idp.issue("U-9999")).toThrow(Unauthorized);
  });
});
