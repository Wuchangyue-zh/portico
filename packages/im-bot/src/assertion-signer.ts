/**
 * 调用人断言的签发方（认证设计 §10.2 / §10.3，与 runtime 的 assertion 模式配对）。
 *
 * 机器人服务在**验过平台签名、查到工号之后**调用这里，为这一轮对话签一个短时断言。
 * 断言里的身份只来自这里的参数——大模型看不到私钥，也看不到断言的签发过程。
 *
 * 约束（与 runtime/src/auth/assertion.ts 的校验一一对应）：
 *   - 头部 typ = portico-caller+jwt，alg 由私钥曲线决定（P-256 → ES256，Ed25519 → EdDSA），带 kid；
 *   - iss / aud 固定；iat = 现在；exp = 现在 + ttl，ttl 不超过 600 秒；jti 随机；
 *   - sub 与 groups 先按 runtime 的同一套格式规则校验，不合规就不签（不把问题推给验证方）。
 */
import { randomUUID } from "node:crypto";

import { SignJWT, importJWK } from "jose";

import {
  ASSERTION_TYP,
  MAX_ASSERTION_LIFETIME_SECONDS,
  MAX_GROUPS,
  SOURCE_PLATFORMS,
  isValidGroupName,
  isValidSubjectId,
} from "@portico/runtime";

export const DEFAULT_ASSERTION_TTL_SECONDS = 300;

export type SourcePlatform = (typeof SOURCE_PLATFORMS)[number];

export interface AssertionSubject {
  /** 旧系统认识的员工标识（通常是工号）。 */
  readonly subjectId: string;
  readonly displayName?: string;
  readonly groups: readonly string[];
  readonly srcPlatform: SourcePlatform;
  /** 平台上的原始账号，便于审计追溯。 */
  readonly srcUserId: string;
}

type PrivateKey = Awaited<ReturnType<typeof importJWK>>;

const KID = /^[A-Za-z0-9._:-]{1,64}$/;
const SRC_USER_ID = /^[A-Za-z0-9._@-]{1,128}$/;

export class AssertionSignerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AssertionSignerError";
  }
}

function checkIdentifier(name: string, value: string): string {
  if (value === "" || value.length > 256 || /\s/.test(value)) {
    throw new AssertionSignerError(`${name} 不合规：不能为空或含空白，且不超过 256 个字符`);
  }
  return value;
}

export class AssertionSigner {
  readonly #key: PrivateKey;
  readonly #alg: "ES256" | "EdDSA";
  readonly #kid: string;
  readonly #issuer: string;
  readonly #audience: string;
  readonly #ttlSeconds: number;

  private constructor(init: {
    key: PrivateKey;
    alg: "ES256" | "EdDSA";
    kid: string;
    issuer: string;
    audience: string;
    ttlSeconds: number;
  }) {
    this.#key = init.key;
    this.#alg = init.alg;
    this.#kid = init.kid;
    this.#issuer = init.issuer;
    this.#audience = init.audience;
    this.#ttlSeconds = init.ttlSeconds;
  }

  /**
   * 从私钥 JWK 建一个签发方。只接受 P-256 与 Ed25519 的私钥，必须带 kid。
   * 错误信息里绝不回显私钥字段。
   */
  static async fromPrivateJwk(
    jwk: unknown,
    options: { readonly issuer: string; readonly audience: string; readonly ttlSeconds?: number },
  ): Promise<AssertionSigner> {
    if (typeof jwk !== "object" || jwk === null || Array.isArray(jwk)) {
      throw new AssertionSignerError("签名私钥必须是 JWK 对象");
    }
    const fields = jwk as Record<string, unknown>;
    const kty = fields["kty"];
    const crv = fields["crv"];
    let alg: "ES256" | "EdDSA";
    if (kty === "EC" && crv === "P-256") {
      alg = "ES256";
    } else if (kty === "OKP" && crv === "Ed25519") {
      alg = "EdDSA";
    } else {
      throw new AssertionSignerError("签名私钥只支持 P-256（ES256）或 Ed25519（EdDSA）");
    }
    if (typeof fields["d"] !== "string" || fields["d"] === "") {
      throw new AssertionSignerError("签名私钥缺少 d：这里需要的是私钥，不是公钥");
    }
    const kid = fields["kid"];
    if (typeof kid !== "string" || !KID.test(kid)) {
      throw new AssertionSignerError("签名私钥必须带 kid（1–64 位，字母、数字与 . _ : -）");
    }

    const ttlSeconds = options.ttlSeconds ?? DEFAULT_ASSERTION_TTL_SECONDS;
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > MAX_ASSERTION_LIFETIME_SECONDS) {
      throw new AssertionSignerError(
        `断言有效期必须是 1–${String(MAX_ASSERTION_LIFETIME_SECONDS)} 秒的整数`,
      );
    }

    let key: PrivateKey;
    try {
      key = await importJWK({ ...fields, alg }, alg);
    } catch {
      throw new AssertionSignerError("签名私钥无法导入");
    }

    return new AssertionSigner({
      key,
      alg,
      kid,
      issuer: checkIdentifier("issuer", options.issuer),
      audience: checkIdentifier("audience", options.audience),
      ttlSeconds,
    });
  }

  get kid(): string {
    return this.#kid;
  }

  /** 为一个已确认身份的员工签断言。`nowMs` 只为测试注入。 */
  async sign(subject: AssertionSubject, nowMs: number = Date.now()): Promise<string> {
    if (!isValidSubjectId(subject.subjectId)) {
      throw new AssertionSignerError("员工标识不合规，拒绝签发");
    }
    if (subject.groups.length > MAX_GROUPS || !subject.groups.every(isValidGroupName)) {
      throw new AssertionSignerError("组名不合规，拒绝签发");
    }
    if (!(SOURCE_PLATFORMS as readonly string[]).includes(subject.srcPlatform)) {
      throw new AssertionSignerError("来源平台不合规，拒绝签发");
    }
    if (!SRC_USER_ID.test(subject.srcUserId)) {
      throw new AssertionSignerError("平台账号不合规，拒绝签发");
    }
    const name = subject.displayName;
    if (name !== undefined && (name === "" || name.length > 128)) {
      throw new AssertionSignerError("显示名不合规，拒绝签发");
    }

    const issuedAt = Math.floor(nowMs / 1000);
    return new SignJWT({
      groups: [...subject.groups],
      ...(name === undefined ? {} : { name }),
      src_platform: subject.srcPlatform,
      src_userid: subject.srcUserId,
    })
      .setProtectedHeader({ alg: this.#alg, kid: this.#kid, typ: ASSERTION_TYP })
      .setIssuer(this.#issuer)
      .setAudience(this.#audience)
      .setSubject(subject.subjectId)
      .setIssuedAt(issuedAt)
      .setExpirationTime(issuedAt + this.#ttlSeconds)
      .setJti(randomUUID())
      .sign(this.#key);
  }
}
