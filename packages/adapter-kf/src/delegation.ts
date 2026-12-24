/**
 * Portico → 旧系统的委托令牌签发方（设计 §4.1）。
 *
 * 和机器人断言是两回事：机器人断言证明"这个员工在跟机器人说话"，由 Portico 验；
 * 委托令牌是 Portico 在**验过身份、过完策略之后**签给旧系统的，证明"Portico 替这个员工调这一个能力"。
 * Portico 绝不把机器人断言转发给旧系统。
 *
 *   - 头部 alg=ES256（只支持 P-256：旧系统跑 Node 16，用内置 crypto 验，不引 jose）、typ、kid；
 *   - iss、aud 固定；sub 是员工标识；cap 限定能力；trc 是 Portico 的 trace_id；
 *   - exp - iat ≤ 60 秒；jti 随机，旧系统据此拒绝重放。
 */
import { randomUUID } from "node:crypto";

import { SignJWT, exportJWK, generateKeyPair, importJWK } from "jose";

import { DELEGATION_TYP, MAX_DELEGATION_LIFETIME_SECONDS } from "./protocol.ts";

export const DEFAULT_DELEGATION_TTL_SECONDS = 30;
export const DEFAULT_DELEGATION_ISSUER = "portico";

const KID = /^[A-Za-z0-9._:-]{1,64}$/;
const SUBJECT = /^[A-Za-z0-9._@-]{1,64}$/;
const CAPABILITY = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_-]*)+$/;
const TRACE = /^[A-Za-z0-9_-]{1,64}$/;
const AUDIENCE = /^[A-Za-z0-9._:-]{1,64}$/;

type PrivateKey = Awaited<ReturnType<typeof importJWK>>;

export class DelegationSignerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DelegationSignerError";
  }
}

export interface DelegationClaims {
  readonly subjectId: string;
  readonly capabilityId: string;
  readonly traceId: string;
}

export class DelegationSigner {
  readonly #key: PrivateKey;
  readonly #kid: string;
  readonly #issuer: string;
  readonly #audience: string;
  readonly #ttlSeconds: number;

  private constructor(init: { key: PrivateKey; kid: string; issuer: string; audience: string; ttlSeconds: number }) {
    this.#key = init.key;
    this.#kid = init.kid;
    this.#issuer = init.issuer;
    this.#audience = init.audience;
    this.#ttlSeconds = init.ttlSeconds;
  }

  /** 只接受带 kid 的 P-256 私钥 JWK。错误信息里绝不回显私钥字段。 */
  static async fromPrivateJwk(
    jwk: unknown,
    options: { readonly audience: string; readonly issuer?: string; readonly ttlSeconds?: number },
  ): Promise<DelegationSigner> {
    if (typeof jwk !== "object" || jwk === null || Array.isArray(jwk)) {
      throw new DelegationSignerError("委托令牌私钥必须是 JWK 对象");
    }
    const fields = jwk as Record<string, unknown>;
    if (fields["kty"] !== "EC" || fields["crv"] !== "P-256") {
      throw new DelegationSignerError("委托令牌私钥只支持 P-256（ES256）：旧系统用 Node 内置 crypto 验签");
    }
    if (typeof fields["d"] !== "string" || fields["d"] === "") {
      throw new DelegationSignerError("委托令牌私钥缺少 d：这里需要的是私钥，不是公钥");
    }
    const kid = fields["kid"];
    if (typeof kid !== "string" || !KID.test(kid)) {
      throw new DelegationSignerError("委托令牌私钥必须带 kid（1–64 位，字母、数字与 . _ : -）");
    }
    const ttlSeconds = options.ttlSeconds ?? DEFAULT_DELEGATION_TTL_SECONDS;
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > MAX_DELEGATION_LIFETIME_SECONDS) {
      throw new DelegationSignerError(`委托令牌有效期必须是 1–${String(MAX_DELEGATION_LIFETIME_SECONDS)} 秒的整数`);
    }
    const issuer = options.issuer ?? DEFAULT_DELEGATION_ISSUER;
    if (!AUDIENCE.test(options.audience) || !AUDIENCE.test(issuer)) {
      throw new DelegationSignerError("委托令牌的 issuer / audience 只能是 1–64 位字母、数字与 . _ : -");
    }
    let key: PrivateKey;
    try {
      key = await importJWK({ ...fields, alg: "ES256" }, "ES256");
    } catch {
      throw new DelegationSignerError("委托令牌私钥无法导入");
    }
    return new DelegationSigner({ key, kid, issuer, audience: options.audience, ttlSeconds });
  }

  get kid(): string {
    return this.#kid;
  }

  get audience(): string {
    return this.#audience;
  }

  /** `nowMs` 只为测试注入。 */
  async sign(claims: DelegationClaims, nowMs: number = Date.now()): Promise<string> {
    if (!SUBJECT.test(claims.subjectId)) {
      throw new DelegationSignerError("员工标识不合规，拒绝签发委托令牌");
    }
    if (!CAPABILITY.test(claims.capabilityId)) {
      throw new DelegationSignerError("能力 ID 不合规，拒绝签发委托令牌");
    }
    if (!TRACE.test(claims.traceId)) {
      throw new DelegationSignerError("trace_id 不合规，拒绝签发委托令牌");
    }
    const issuedAt = Math.floor(nowMs / 1000);
    return new SignJWT({ cap: claims.capabilityId, trc: claims.traceId })
      .setProtectedHeader({ alg: "ES256", kid: this.#kid, typ: DELEGATION_TYP })
      .setIssuer(this.#issuer)
      .setAudience(this.#audience)
      .setSubject(claims.subjectId)
      .setIssuedAt(issuedAt)
      .setExpirationTime(issuedAt + this.#ttlSeconds)
      .setJti(randomUUID())
      .sign(this.#key);
  }
}

export interface DelegationKeyPair {
  /** 私钥 JWK（带 kid、alg），只给 Portico：`PORTICO_DELEGATION_SIGNING_KEY`。 */
  readonly privateJwk: Readonly<Record<string, unknown>>;
  /** 公钥 JWKS，给旧系统：`PORTICO_PUBLIC_KEYS`。 */
  readonly publicJwks: { readonly keys: readonly Readonly<Record<string, unknown>>[] };
}

function publicEntry(x: string, y: string, kid: string): Record<string, unknown> {
  return { kty: "EC", crv: "P-256", x, y, kid, alg: "ES256", use: "sig" };
}

/** 生成一对委托令牌密钥（P-256）。 */
export async function generateDelegationKeyPair(kid: string): Promise<DelegationKeyPair> {
  if (!KID.test(kid)) {
    throw new DelegationSignerError("kid 只能是 1–64 位字母、数字与 . _ : -");
  }
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const jwk = await exportJWK(privateKey);
  if (typeof jwk.x !== "string" || typeof jwk.y !== "string") {
    throw new DelegationSignerError("生成的私钥缺少公钥坐标");
  }
  return {
    privateJwk: { ...jwk, kid, alg: "ES256" },
    publicJwks: { keys: [publicEntry(jwk.x, jwk.y, kid)] },
  };
}

/**
 * 从私钥 JWK 算出给旧系统的公钥 JWKS（只取 x、y、kid，丢掉 d）。
 * 不验证 d 与 x/y 是否配对：配错了，旧系统验签会失败（TOKEN_INVALID），不会放行。
 */
export function publicJwksFromPrivate(jwk: unknown): DelegationKeyPair["publicJwks"] {
  if (typeof jwk !== "object" || jwk === null || Array.isArray(jwk)) {
    throw new DelegationSignerError("委托令牌私钥必须是 JWK 对象");
  }
  const fields = jwk as Record<string, unknown>;
  const { x, y, kid } = fields;
  if (fields["kty"] !== "EC" || fields["crv"] !== "P-256" || typeof x !== "string" || typeof y !== "string") {
    throw new DelegationSignerError("委托令牌私钥只支持 P-256（ES256）");
  }
  if (typeof kid !== "string" || !KID.test(kid)) {
    throw new DelegationSignerError("委托令牌私钥必须带 kid（1–64 位，字母、数字与 . _ : -）");
  }
  return { keys: [publicEntry(x, y, kid)] };
}
