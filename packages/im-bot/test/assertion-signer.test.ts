/**
 * 断言签发方与 runtime 验证方的配对测试：im-bot 签出来的断言，runtime 的 assertion 模式
 * 必须能验过；签发方自己的输入校验必须先于签名。
 */
import { describe, expect, it } from "vitest";

import { decodeProtectedHeader, decodeJwt, exportJWK, generateKeyPair } from "jose";
import type { JWK } from "jose";

import { ASSERTION_TYP, AssertionAuthenticator, parseAssertionKeys } from "@portico/runtime";

import { AssertionSigner, AssertionSignerError } from "../src/index.ts";

const ISSUER = "https://bot.portico.test";
const AUDIENCE = "portico";

async function keyPair(alg: "ES256" | "EdDSA", kid: string): Promise<{ privateJwk: JWK; publicJwk: JWK }> {
  const pair = await generateKeyPair(alg, { extractable: true, ...(alg === "EdDSA" ? { crv: "Ed25519" } : {}) });
  const privateJwk = { ...(await exportJWK(pair.privateKey)), kid };
  const exported = await exportJWK(pair.publicKey);
  const publicJwk: JWK = { kid, alg };
  for (const field of ["kty", "crv", "x", "y"] as const) {
    const value = exported[field];
    if (typeof value === "string") {
      publicJwk[field] = value;
    }
  }
  return { privateJwk, publicJwk };
}

const SUBJECT = {
  subjectId: "E10023",
  displayName: "张三",
  groups: ["dept:1023", "role:sales"],
  srcPlatform: "wecom" as const,
  srcUserId: "zhangsan",
};

describe("AssertionSigner", () => {
  it("ES256：签出的断言能被 runtime 的 assertion 模式验过，身份一致", async () => {
    const { privateJwk, publicJwk } = await keyPair("ES256", "bot-1");
    const signer = await AssertionSigner.fromPrivateJwk(privateJwk, { issuer: ISSUER, audience: AUDIENCE });
    const assertion = await signer.sign(SUBJECT);

    const verifier = new AssertionAuthenticator({
      issuer: ISSUER,
      audience: AUDIENCE,
      keys: parseAssertionKeys(JSON.stringify({ keys: [publicJwk] })),
    });
    const caller = await verifier.authenticate({ authorization: `Bearer ${assertion}` });
    expect(caller.subjectId).toBe("E10023");
    expect(caller.displayName).toBe("张三");
    expect([...caller.groups]).toEqual(["dept:1023", "role:sales"]);
  });

  it("EdDSA 同样可用", async () => {
    const { privateJwk, publicJwk } = await keyPair("EdDSA", "bot-ed");
    const signer = await AssertionSigner.fromPrivateJwk(privateJwk, { issuer: ISSUER, audience: AUDIENCE });
    const verifier = new AssertionAuthenticator({
      issuer: ISSUER,
      audience: AUDIENCE,
      keys: parseAssertionKeys(JSON.stringify({ keys: [publicJwk] })),
    });
    const caller = await verifier.authenticate({ authorization: `Bearer ${await signer.sign(SUBJECT)}` });
    expect(caller.subjectId).toBe("E10023");
  });

  it("头部与声明：typ、kid、iss、aud、5 分钟有效期、随机 jti、来源平台", async () => {
    const { privateJwk } = await keyPair("ES256", "bot-1");
    const signer = await AssertionSigner.fromPrivateJwk(privateJwk, { issuer: ISSUER, audience: AUDIENCE });
    const nowMs = 1_800_000_000_000;
    const first = await signer.sign(SUBJECT, nowMs);
    const second = await signer.sign(SUBJECT, nowMs);

    expect(decodeProtectedHeader(first)).toEqual({ alg: "ES256", kid: "bot-1", typ: ASSERTION_TYP });
    const claims = decodeJwt(first);
    expect(claims.iss).toBe(ISSUER);
    expect(claims.aud).toBe(AUDIENCE);
    expect(claims.sub).toBe("E10023");
    expect(claims.iat).toBe(1_800_000_000);
    expect(claims.exp).toBe(1_800_000_300);
    expect(claims["src_platform"]).toBe("wecom");
    expect(claims["src_userid"]).toBe("zhangsan");
    expect(typeof claims.jti).toBe("string");
    expect(decodeJwt(second).jti).not.toBe(claims.jti);
  });

  it("别人的公钥验不过（签发方与验证方的钥匙必须配对）", async () => {
    const mine = await keyPair("ES256", "bot-1");
    const theirs = await keyPair("ES256", "bot-1");
    const signer = await AssertionSigner.fromPrivateJwk(mine.privateJwk, { issuer: ISSUER, audience: AUDIENCE });
    const verifier = new AssertionAuthenticator({
      issuer: ISSUER,
      audience: AUDIENCE,
      keys: parseAssertionKeys(JSON.stringify({ keys: [theirs.publicJwk] })),
    });
    await expect(
      verifier.authenticate({ authorization: `Bearer ${await signer.sign(SUBJECT)}` }),
    ).rejects.toMatchObject({ details: { reason: "bad_signature" } });
  });

  it("只给公钥：拒绝（这里需要私钥）", async () => {
    const { publicJwk } = await keyPair("ES256", "bot-1");
    await expect(
      AssertionSigner.fromPrivateJwk(publicJwk, { issuer: ISSUER, audience: AUDIENCE }),
    ).rejects.toThrow(/缺少 d/);
  });

  it("缺 kid、RSA、对称密钥：拒绝，错误信息里没有私钥内容", async () => {
    const { privateJwk } = await keyPair("ES256", "bot-1");
    const noKid: Record<string, unknown> = { ...privateJwk };
    delete noKid["kid"];
    const error: unknown = await AssertionSigner.fromPrivateJwk(noKid, { issuer: ISSUER, audience: AUDIENCE }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(AssertionSignerError);
    expect((error as Error).message).not.toContain(String(privateJwk.d));

    await expect(
      AssertionSigner.fromPrivateJwk({ kty: "RSA", n: "x", e: "AQAB", d: "y", kid: "k" }, { issuer: ISSUER, audience: AUDIENCE }),
    ).rejects.toThrow(/P-256/);
    await expect(
      AssertionSigner.fromPrivateJwk({ kty: "oct", k: "c2VjcmV0", kid: "k" }, { issuer: ISSUER, audience: AUDIENCE }),
    ).rejects.toThrow(/P-256/);
  });

  it("有效期超过 10 分钟或不是正整数：拒绝", async () => {
    const { privateJwk } = await keyPair("ES256", "bot-1");
    for (const ttlSeconds of [601, 0, 1.5]) {
      await expect(
        AssertionSigner.fromPrivateJwk(privateJwk, { issuer: ISSUER, audience: AUDIENCE, ttlSeconds }),
      ).rejects.toThrow(/有效期/);
    }
  });

  it("输入不合规就不签：工号、组名、平台、平台账号、显示名", async () => {
    const { privateJwk } = await keyPair("ES256", "bot-1");
    const signer = await AssertionSigner.fromPrivateJwk(privateJwk, { issuer: ISSUER, audience: AUDIENCE });
    const cases = [
      { ...SUBJECT, subjectId: "E 10023" },
      { ...SUBJECT, groups: ["dept:1023\u200b"] },
      { ...SUBJECT, srcPlatform: "feishu" as unknown as "wecom" },
      { ...SUBJECT, srcUserId: "zhang san" },
      { ...SUBJECT, displayName: "" },
    ];
    for (const subject of cases) {
      await expect(signer.sign(subject)).rejects.toBeInstanceOf(AssertionSignerError);
    }
  });
});
