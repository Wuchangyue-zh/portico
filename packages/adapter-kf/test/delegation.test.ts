import { createLocalJWKSet, decodeProtectedHeader, exportJWK, generateKeyPair, importJWK, jwtVerify } from "jose";
import type { JWK } from "jose";
import { describe, expect, it } from "vitest";

import {
  DELEGATION_TYP,
  DelegationSigner,
  DelegationSignerError,
  generateDelegationKeyPair,
  publicJwksFromPrivate,
} from "../src/index.ts";
import { es256Pair } from "./keys.ts";

const claims = { subjectId: "0020500001", capabilityId: "kf.hospital.search", traceId: "trc_0123abcd" };

describe("DelegationSigner", () => {
  it("签出的令牌：ES256、typ、kid、iss/aud/sub/cap/trc/jti，寿命等于 ttl", async () => {
    const pair = await es256Pair();
    const signer = await DelegationSigner.fromPrivateJwk(pair.privateJwk, {
      audience: "platform_management_api",
      ttlSeconds: 30,
    });
    const token = await signer.sign(claims, 1_800_000_000_000);
    const header = decodeProtectedHeader(token);
    expect(header).toEqual({ alg: "ES256", kid: "portico-2026-12-24", typ: DELEGATION_TYP });
    const { payload } = await jwtVerify(token, await importJWK(pair.publicJwk, "ES256"), {
      issuer: "portico",
      audience: "platform_management_api",
      typ: DELEGATION_TYP,
      currentDate: new Date(1_800_000_010_000),
    });
    expect(payload.sub).toBe("0020500001");
    expect(payload["cap"]).toBe("kf.hospital.search");
    expect(payload["trc"]).toBe("trc_0123abcd");
    expect(payload.iat).toBe(1_800_000_000);
    expect(payload.exp).toBe(1_800_000_030);
    expect(typeof payload.jti).toBe("string");
  });

  it("每次签出的 jti 都不同", async () => {
    const signer = await DelegationSigner.fromPrivateJwk((await es256Pair()).privateJwk, { audience: "x" });
    const a = decodeJti(await signer.sign(claims));
    const b = decodeJti(await signer.sign(claims));
    expect(a).not.toBe(b);
  });

  it("只收带 kid 的 P-256 私钥", async () => {
    const pair = await es256Pair();
    const noKid: Record<string, unknown> = { ...pair.privateJwk };
    delete noKid["kid"];
    await expect(DelegationSigner.fromPrivateJwk(noKid, { audience: "x" })).rejects.toThrow(DelegationSignerError);
    await expect(DelegationSigner.fromPrivateJwk(pair.publicJwk, { audience: "x" })).rejects.toThrow(/私钥/);
    const ed = await generateKeyPair("EdDSA", { extractable: true });
    await expect(
      DelegationSigner.fromPrivateJwk({ ...(await exportJWK(ed.privateKey)), kid: "k" }, { audience: "x" }),
    ).rejects.toThrow(/P-256/);
    await expect(DelegationSigner.fromPrivateJwk("not-a-jwk", { audience: "x" })).rejects.toThrow(DelegationSignerError);
  });

  it("错误信息不回显私钥", async () => {
    const pair = await es256Pair();
    const broken = { ...pair.privateJwk, x: "AAAA" };
    const error = await DelegationSigner.fromPrivateJwk(broken, { audience: "x" }).catch((e: unknown) => e);
    expect(String(error)).not.toContain(String(pair.privateJwk.d));
  });

  it("寿命超过 60 秒、issuer/audience 不合规时拒绝创建", async () => {
    const { privateJwk } = await es256Pair();
    await expect(DelegationSigner.fromPrivateJwk(privateJwk, { audience: "x", ttlSeconds: 61 })).rejects.toThrow(/60/);
    await expect(DelegationSigner.fromPrivateJwk(privateJwk, { audience: "x", ttlSeconds: 0 })).rejects.toThrow();
    await expect(DelegationSigner.fromPrivateJwk(privateJwk, { audience: "has space" })).rejects.toThrow();
  });

  it("员工标识、能力 ID、trace_id 不合规时拒绝签发", async () => {
    const signer = await DelegationSigner.fromPrivateJwk((await es256Pair()).privateJwk, { audience: "x" });
    await expect(signer.sign({ ...claims, subjectId: "" })).rejects.toThrow(/员工标识/);
    await expect(signer.sign({ ...claims, subjectId: "a b" })).rejects.toThrow(/员工标识/);
    await expect(signer.sign({ ...claims, capabilityId: "Kf.Hospital" })).rejects.toThrow(/能力/);
    await expect(signer.sign({ ...claims, traceId: "trc/../x" })).rejects.toThrow(/trace_id/);
  });
});

describe("委托令牌密钥生成（pnpm delegation:keygen）", () => {
  it("生成的私钥能签，公钥 JWKS 能验；公钥里没有 d", async () => {
    const pair = await generateDelegationKeyPair("portico-2026-12-24");
    expect(pair.privateJwk["kid"]).toBe("portico-2026-12-24");
    expect(typeof pair.privateJwk["d"]).toBe("string");
    const publicKey = pair.publicJwks.keys[0] ?? {};
    expect(Object.keys(publicKey).sort()).toEqual(["alg", "crv", "kid", "kty", "use", "x", "y"]);
    const signer = await DelegationSigner.fromPrivateJwk(pair.privateJwk, { audience: "platform_management_api" });
    const token = await signer.sign(claims);
    const jwks = createLocalJWKSet({ keys: pair.publicJwks.keys as JWK[] });
    const { payload } = await jwtVerify(token, jwks, { audience: "platform_management_api", typ: DELEGATION_TYP });
    expect(payload.sub).toBe("0020500001");
  });

  it("--show-public：从私钥算出的公钥与生成时给的一样", async () => {
    const pair = await generateDelegationKeyPair("k1");
    expect(publicJwksFromPrivate(pair.privateJwk)).toEqual(pair.publicJwks);
  });

  it("kid 不合规、私钥不是 P-256 / 没有 kid 时报错", async () => {
    await expect(generateDelegationKeyPair("bad kid")).rejects.toThrow(DelegationSignerError);
    expect(() => publicJwksFromPrivate("x")).toThrow(DelegationSignerError);
    const { privateJwk } = await es256Pair();
    expect(() => publicJwksFromPrivate({ ...privateJwk, crv: "P-384" })).toThrow(/P-256/);
    expect(() => publicJwksFromPrivate({ ...privateJwk, kid: undefined })).toThrow(/kid/);
  });
});

function decodeJti(token: string): unknown {
  const payload = token.split(".")[1] ?? "";
  return (JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>)["jti"];
}
