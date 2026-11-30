/**
 * P04 阻断项：调用人身份必须端到端可信，且不可伪造（身份层部分）。
 *
 * 这里只放纯身份/目录的单元测试；依赖 mock ERP 适配器的用例在
 * examples/mock-legacy/test/p04_identity_not_forgeable.test.ts（同一批测试名）。
 * 对应 poc-python-final:poc/tests/test_p04_identity_not_forgeable.py。
 */
import { createHmac } from "node:crypto";

import { describe, expect, it } from "vitest";

import { IdentityProvider, Unauthorized } from "../src/index.ts";
import { SECRET, makeDirectory, makeIdp } from "./fixtures.ts";

function decodePayload(token: string): Record<string, unknown> {
  const payloadB64 = token.split(".")[1] ?? "";
  const json = Buffer.from(payloadB64, "base64url").toString("utf8");
  return JSON.parse(json) as Record<string, unknown>;
}

/** 用测试密钥手工签一个令牌，用来构造"合法签名 + 奇怪载荷"的用例。 */
function signForTest(claims: Record<string, unknown>): string {
  return signRawPayloadForTest(JSON.stringify(claims));
}

/** 直接给原始载荷文本签名：用来造 JSON.stringify 表达不出来的值（例如 1e400 → Infinity）。 */
function signRawPayloadForTest(payloadJson: string): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(payloadJson, "utf8").toString("base64url");
  const signature = createHmac("sha256", SECRET)
    .update(`${header}.${payload}`, "ascii")
    .digest("base64url");
  return `${header}.${payload}.${signature}`;
}

/** 把某个 ASCII 字符换成"低字节相同"的非 ASCII 字符（U+0100 + code）。 */
function sameLowByteNonAscii(char: string): string {
  return String.fromCodePoint(0x100 + (char.codePointAt(0) ?? 0));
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

  // ---- D-13：令牌段的字符集 ----

  it("D-13 令牌段必须是 base64url 字符集：同低字节的非 ASCII 字符会被拒", () => {
    // 漏洞复现：Node 的 "ascii" 编码只保留低字节，把 header 里的 'A' 换成
    // 'Ł'（U+0141，低字节 0x41）后，签名输入字节完全相同，签名照样通过。
    // 这样同一个令牌可以有无数种写法，令牌就不再是不透明的了。
    const idp = makeIdp();
    const token = idp.issue("U-1001");
    const [header = "", payload = "", signature = ""] = token.split(".");
    const index = header.search(/[A-Za-z0-9]/);
    expect(index).toBeGreaterThanOrEqual(0);

    const ascii = header[index] ?? "A";
    const forged = `${header.slice(0, index)}${sameLowByteNonAscii(ascii)}${header.slice(index + 1)}`;

    // 前提：这两个字符的低字节确实相同，否则这条用例测不到点子上
    expect(Buffer.from(forged, "ascii")).toEqual(Buffer.from(header, "ascii"));
    expect(forged).not.toBe(header);

    expect(() => idp.authenticate(`${forged}.${payload}.${signature}`)).toThrow(Unauthorized);
  });

  it("D-13 载荷段的非 ASCII 字符同样被拒", () => {
    const idp = makeIdp();
    const token = idp.issue("U-1001");
    const [header = "", payload = "", signature = ""] = token.split(".");
    const index = payload.search(/[A-Za-z0-9]/);
    const ascii = payload[index] ?? "A";
    const forged = `${payload.slice(0, index)}${sameLowByteNonAscii(ascii)}${payload.slice(index + 1)}`;

    expect(() => idp.authenticate(`${header}.${forged}.${signature}`)).toThrow(Unauthorized);
  });

  it("D-13 签名段必须是 base64url 字符集", () => {
    const idp = makeIdp();
    const token = idp.issue("U-1001");
    const [header = "", payload = "", signature = ""] = token.split(".");
    const forged = `${signature.slice(0, -1)}${sameLowByteNonAscii(signature.at(-1) ?? "A")}`;

    expect(forged.length).toBe(signature.length);
    expect(() => idp.authenticate(`${header}.${payload}.${forged}`)).toThrow(Unauthorized);
  });

  // ---- C3-2：exp 的 fail-open ----

  it("exp 不是数字时按已过期处理", () => {
    // 原实现用 Number(claims.exp ?? 0) <= now：Number("x") 是 NaN，
    // 而 NaN <= n 恒为 false，于是"过期时间说不清"被当成了"没有过期"。
    const idp = makeIdp();
    const now = Math.floor(Date.now() / 1000);
    const token = signForTest({ sub: "U-1001", org: "org-demo", iat: now, exp: "x" });

    expect(() => idp.authenticate(token)).toThrow(Unauthorized);
  });

  it("exp 缺失时按已过期处理", () => {
    const idp = makeIdp();
    const now = Math.floor(Date.now() / 1000);
    const token = signForTest({ sub: "U-1001", org: "org-demo", iat: now });

    expect(() => idp.authenticate(token)).toThrow(Unauthorized);
  });

  it("exp 是 null、布尔、对象或数组时按已过期处理", () => {
    const idp = makeIdp();
    const now = Math.floor(Date.now() / 1000);

    for (const exp of [null, true, { n: 1 }, [1]]) {
      const token = signForTest({ sub: "U-1001", org: "org-demo", iat: now, exp });
      expect(() => idp.authenticate(token), JSON.stringify(exp)).toThrow(Unauthorized);
    }
  });

  it("exp 溢出成 Infinity 时按已过期处理（原始载荷 1e400）", () => {
    // JSON.stringify(Infinity) 是 null，写不出这个用例，只能给原始载荷文本签名。
    // JSON.parse("1e400") 得到 Infinity：typeof 是 number，但不是有限数。
    const now = Math.floor(Date.now() / 1000);
    const token = signRawPayloadForTest(
      `{"sub":"U-1001","org":"org-demo","iat":${String(now)},"exp":1e400}`,
    );

    // 前提：这份载荷确实解析出 Infinity，否则没测到点子上
    const payloadB64 = token.split(".")[1] ?? "";
    const parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as {
      exp: number;
    };
    expect(parsed.exp).toBe(Number.POSITIVE_INFINITY);

    expect(() => makeIdp().authenticate(token)).toThrow(Unauthorized);
  });

  it("exp 是数字且未到期时正常认证", () => {
    const idp = makeIdp();
    const now = Math.floor(Date.now() / 1000);
    const token = signForTest({ sub: "U-1001", org: "org-demo", iat: now, exp: now + 600 });

    expect(idp.authenticate(token).subjectId).toBe("U-1001");
  });

  // ---- 预备要求 ⑩：入口的运行时类型判断 ----

  it("⑩ 令牌不是字符串时拒绝，而不是在 split 上抛 TypeError", () => {
    // 原来 authenticate(token: string) 只有类型标注，没有运行期判断：
    // 传 null/数字/对象会在 token.split 处抛 TypeError（500），而不是 401。
    const idp = makeIdp();

    const badTokens: unknown[] = [null, undefined, 12_345, {}, ["a", "b", "c"], Symbol("t")];
    for (const bad of badTokens) {
      expect(() => idp.authenticate(bad as string), typeof bad).toThrow(Unauthorized);
    }
  });

  it("⑩ sub 不是字符串时拒绝（数组/数字不能被 String() 悄悄转成合法主体）", () => {
    // String(["U-1001"]) === "U-1001"，会把数组载荷变成一个合法主体。
    const idp = makeIdp();
    const now = Math.floor(Date.now() / 1000);
    const exp = now + 600;

    for (const sub of [["U-1001"], 1001, { id: "U-1001" }, "", null]) {
      const token = signForTest({ sub, org: "org-demo", iat: now, exp });
      expect(() => idp.authenticate(token), JSON.stringify(sub)).toThrow(Unauthorized);
    }
  });

  it("⑩ sub 是正常字符串时仍然通过", () => {
    const idp = makeIdp();
    const now = Math.floor(Date.now() / 1000);
    const token = signForTest({ sub: "U-1001", org: "org-demo", iat: now, exp: now + 600 });

    expect(idp.authenticate(token).subjectId).toBe("U-1001");
  });
});
