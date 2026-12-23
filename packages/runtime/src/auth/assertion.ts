/**
 * `assertion` 模式（认证设计 §10.3）：验证可信签发方（钉钉 / 企业微信机器人服务）签发的
 * 短时调用人断言。
 *
 * 链路：机器人服务先校验平台推送消息的签名，取出发送人，映射成工号，再用**自己的私钥**
 * 签一个 JWT 断言；大模型选好工具后，机器人带着这个断言调用 Portico。Portico 这里
 * **只持有公钥**——Portico 被攻破也拿不到签发能力。
 *
 * 断言的硬性要求（任何一条不满足都 401，且不调用网关）：
 *   - 头部 `typ` 必须是 {@link ASSERTION_TYP}（RFC 8725 显式类型）：同一签发方签的别的
 *     JWT（例如 ID Token）不能被拿来冒充调用人断言；
 *   - 算法只允许 ES256 / EdDSA；`none`、HS* 一律拒绝（防算法混淆）；
 *   - 头部必须带 `kid`，且命中配置里的公钥（支持多把，便于轮换）；
 *   - `iss` 与 `aud` 完全匹配配置；
 *   - 必须有 `exp`、`iat`、`jti`、`sub`；寿命（exp − iat）不超过 10 分钟，允许 60 秒时钟偏差；
 *   - `sub` 是旧系统认识的员工标识，`groups` 是组名数组。
 *
 * 验签、JWKS 选键、时间声明的判断都交给成熟库 `jose`，不手写 JWT 解析。
 * 日志与错误信息只出现原因类别，不出现断言本身。
 */
import { createLocalJWKSet, jwtVerify } from "jose";
import type { JWK, JWTPayload } from "jose";

import { Unauthorized, ValidationError } from "../errors.ts";
import type { HeaderBag } from "../integrations/obot.ts";
import type { AuthenticatedCaller, Authenticator, PrecheckResult } from "./authenticator.ts";
import {
  BEARER_CHALLENGE,
  HDR_AUTHORIZATION,
  MAX_GROUPS,
  bearerToken,
  isValidGroupName,
  isValidSubjectId,
  parseBearer,
  unauthorizedReason,
} from "./authenticator.ts";

/** 断言头部的 `typ`。签发方与 Portico 必须约定同一个值。 */
export const ASSERTION_TYP = "portico-caller+jwt";

/** 只允许非对称签名算法。 */
export const ASSERTION_ALGORITHMS = ["ES256", "EdDSA"] as const;

/** 断言最长寿命：只覆盖一轮对话里的工具调用。 */
export const MAX_ASSERTION_LIFETIME_SECONDS = 600;

/** 签发方与 Portico 不在同一台机器上，允许的时钟偏差。 */
export const ASSERTION_CLOCK_TOLERANCE_SECONDS = 60;

/** 公钥最多几把：轮换时新旧并存，十把足够。 */
export const MAX_ASSERTION_KEYS = 10;

/**
 * 断言里 `src_platform` 的取值：原始账号来自哪里。
 *
 * `cli` 是本地终端对话（`pnpm chat`，只用于开发和测试）：如实标出"这次是在终端里以某员工身份发起的"，
 * 不冒充企业微信或钉钉。`src_userid` 此时是终端的操作系统用户名。
 */
export const SOURCE_PLATFORMS = ["cli", "dingtalk", "wecom"] as const;

export interface AssertionPublicKey {
  readonly kty: "EC" | "OKP";
  readonly crv: "P-256" | "Ed25519";
  readonly kid: string;
  readonly x: string;
  readonly y?: string;
  readonly alg: "ES256" | "EdDSA";
}

export interface AssertionConfig {
  readonly issuer: string;
  readonly audience: string;
  readonly keys: readonly AssertionPublicKey[];
}

/** P-256 与 Ed25519 的坐标都是 32 字节，base64url 无填充正好 43 个字符。 */
const COORDINATE = /^[A-Za-z0-9_-]{43}$/;
const KID = /^[A-Za-z0-9._:-]{1,64}$/;
const ALLOWED_JWK_FIELDS = new Set(["kty", "crv", "x", "y", "kid", "alg", "use", "key_ops"]);

/** 控制字符与格式字符（含零宽字符）。 */
const INVISIBLE = /[\p{Cc}\p{Cf}]/u;

function validateKey(raw: unknown, label: string): AssertionPublicKey {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ValidationError(`${label}必须是 JWK 对象`);
  }
  const fields = raw as Record<string, unknown>;

  // 先查私钥：这条错误最严重，必须优先、明确地报出来（且不回显任何字段值）
  if (Object.hasOwn(fields, "d")) {
    throw new ValidationError(
      `${label}含私钥（d）。Portico 只能持有公钥；私钥只放在签发断言的机器人服务里`,
    );
  }
  if (Object.hasOwn(fields, "k")) {
    throw new ValidationError(`${label}是对称密钥（k）。断言只接受非对称签名`);
  }

  const kty = fields["kty"];
  if (kty !== "EC" && kty !== "OKP") {
    throw new ValidationError(`${label}的 kty 只能是 EC（P-256）或 OKP（Ed25519）`);
  }
  for (const key of Object.keys(fields)) {
    if (!ALLOWED_JWK_FIELDS.has(key)) {
      throw new ValidationError(`${label}含不支持的字段：${JSON.stringify(key.slice(0, 16))}`);
    }
  }

  const kid = fields["kid"];
  if (typeof kid !== "string" || !KID.test(kid)) {
    throw new ValidationError(`${label}必须带 kid（1–64 位，字母、数字与 . _ : -）`);
  }

  const use = fields["use"];
  if (use !== undefined && use !== "sig") {
    throw new ValidationError(`${label}的 use 只能是 sig`);
  }
  const keyOps = fields["key_ops"];
  if (
    keyOps !== undefined &&
    !(Array.isArray(keyOps) && keyOps.length === 1 && keyOps[0] === "verify")
  ) {
    throw new ValidationError(`${label}的 key_ops 只能是 ["verify"]`);
  }

  const x = fields["x"];
  if (typeof x !== "string" || !COORDINATE.test(x)) {
    throw new ValidationError(`${label}的 x 不合规`);
  }

  const declaredAlg = fields["alg"];
  if (kty === "EC") {
    if (fields["crv"] !== "P-256") {
      throw new ValidationError(`${label}：EC 公钥只支持 P-256`);
    }
    const y = fields["y"];
    if (typeof y !== "string" || !COORDINATE.test(y)) {
      throw new ValidationError(`${label}的 y 不合规`);
    }
    if (declaredAlg !== undefined && declaredAlg !== "ES256") {
      throw new ValidationError(`${label}：P-256 公钥的 alg 只能是 ES256`);
    }
    return { kty, crv: "P-256", kid, x, y, alg: "ES256" };
  }

  if (fields["crv"] !== "Ed25519") {
    throw new ValidationError(`${label}：OKP 公钥只支持 Ed25519`);
  }
  if (Object.hasOwn(fields, "y")) {
    throw new ValidationError(`${label}：Ed25519 公钥不应有 y`);
  }
  if (declaredAlg !== undefined && declaredAlg !== "EdDSA") {
    throw new ValidationError(`${label}：Ed25519 公钥的 alg 只能是 EdDSA`);
  }
  return { kty, crv: "Ed25519", kid, x, alg: "EdDSA" };
}

/**
 * 解析 `PORTICO_ASSERTION_PUBLIC_KEYS`：JWKS 格式（`{"keys":[...]}`）。
 *
 * 只收公钥；kid 必须唯一；每把钥匙的算法由曲线唯一确定，不接受声明与曲线不符的 alg。
 */
export function parseAssertionKeys(text: string | undefined): AssertionPublicKey[] {
  if (text === undefined || text.trim() === "") {
    throw new ValidationError(
      'PORTICO_AUTH_MODE=assertion 需要配置 PORTICO_ASSERTION_PUBLIC_KEYS（JWKS：{"keys":[...]}）',
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ValidationError("PORTICO_ASSERTION_PUBLIC_KEYS 不是合法的 JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ValidationError('PORTICO_ASSERTION_PUBLIC_KEYS 必须是 JWKS 对象：{"keys":[...]}');
  }
  const keys = (parsed as Record<string, unknown>)["keys"];
  if (!Array.isArray(keys) || keys.length === 0) {
    throw new ValidationError("PORTICO_ASSERTION_PUBLIC_KEYS 里至少要有一把公钥");
  }
  if (keys.length > MAX_ASSERTION_KEYS) {
    throw new ValidationError(`PORTICO_ASSERTION_PUBLIC_KEYS 最多 ${String(MAX_ASSERTION_KEYS)} 把公钥`);
  }

  const validated = keys.map((raw, index) => validateKey(raw, `第 ${String(index + 1)} 把公钥`));
  const kids = new Set<string>();
  for (const key of validated) {
    if (kids.has(key.kid)) {
      throw new ValidationError(`公钥的 kid 重复：${key.kid}`);
    }
    kids.add(key.kid);
  }
  return validated;
}

/** 签发方与受众：非空、无空白与控制字符、不超过 256 个字符。 */
export function validateAssertionIdentifier(name: string, value: string | undefined): string {
  if (value === undefined || value === "") {
    throw new ValidationError(`PORTICO_AUTH_MODE=assertion 需要配置 ${name}`);
  }
  if (value.length > 256 || /\s/.test(value) || INVISIBLE.test(value)) {
    throw new ValidationError(`${name} 不合规：不能含空白或控制字符，且不超过 256 个字符`);
  }
  return value;
}

/** 从 jose 的错误对象里取 code 与 claim。不依赖错误类本身，版本升级也不会悄悄失效。 */
function joseFailure(error: unknown): { readonly code: string; readonly claim: string } {
  if (typeof error !== "object" || error === null) {
    return { code: "", claim: "" };
  }
  const code = (error as { code?: unknown }).code;
  const claim = (error as { claim?: unknown }).claim;
  return {
    code: typeof code === "string" ? code : "",
    claim: typeof claim === "string" ? claim : "",
  };
}

/** jose 的失败 → 日志里的原因类别。 */
export function assertionFailureReason(error: unknown): string {
  const { code, claim } = joseFailure(error);
  switch (code) {
    case "ERR_JWT_EXPIRED":
      return "expired";
    case "ERR_JWS_SIGNATURE_VERIFICATION_FAILED":
      return "bad_signature";
    case "ERR_JOSE_ALG_NOT_ALLOWED":
      return "bad_algorithm";
    case "ERR_JWKS_NO_MATCHING_KEY":
      return "unknown_key";
    case "ERR_JWT_CLAIM_VALIDATION_FAILED":
      if (claim === "iss") {
        return "bad_issuer";
      }
      if (claim === "aud") {
        return "bad_audience";
      }
      if (claim === "typ") {
        return "bad_type";
      }
      if (claim === "iat" || claim === "nbf") {
        return "bad_time";
      }
      return "bad_claims";
    default:
      return "malformed_token";
  }
}

function badClaims(what: string): Unauthorized {
  return new Unauthorized(`访问令牌无效：${what}`, { details: { reason: "bad_claims" } });
}

function optionalText(payload: JWTPayload, name: string, maxLength: number): string | undefined {
  const value = payload[name];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || value === "" || value.length > maxLength || INVISIBLE.test(value)) {
    throw badClaims(`${name} 不合规`);
  }
  return value;
}

/** jose 校验通过之后，再按 Portico 自己的约束检查声明。 */
function toCaller(payload: JWTPayload, kid: unknown): AuthenticatedCaller {
  if (typeof kid !== "string" || kid === "") {
    throw new Unauthorized("访问令牌缺少 kid", { details: { reason: "missing_kid" } });
  }

  const { iat, exp } = payload;
  if (typeof iat !== "number" || typeof exp !== "number") {
    throw badClaims("缺少 iat 或 exp");
  }
  if (exp - iat > MAX_ASSERTION_LIFETIME_SECONDS) {
    throw new Unauthorized("访问令牌有效期过长", { details: { reason: "too_long_lived" } });
  }

  const jti = payload.jti;
  if (typeof jti !== "string" || jti === "" || jti.length > 128) {
    throw badClaims("jti 不合规");
  }

  const sub = payload.sub;
  if (!isValidSubjectId(sub)) {
    throw badClaims("sub 不合规");
  }

  const groups = payload["groups"] ?? [];
  if (!Array.isArray(groups) || groups.length > MAX_GROUPS || !groups.every(isValidGroupName)) {
    throw badClaims("groups 必须是组名字符串数组");
  }

  const name = optionalText(payload, "name", 128);

  const platform = payload["src_platform"];
  if (platform !== undefined && !(SOURCE_PLATFORMS as readonly unknown[]).includes(platform)) {
    throw badClaims("src_platform 不合规");
  }
  optionalText(payload, "src_userid", 128);

  return {
    subjectId: sub,
    displayName: name ?? sub,
    groups: new Set<string>(groups),
  };
}

export class AssertionAuthenticator implements Authenticator {
  readonly mode = "assertion" as const;
  readonly watchedHeaders: readonly string[] = [HDR_AUTHORIZATION];
  readonly #issuer: string;
  readonly #audience: string;
  readonly #keySet: ReturnType<typeof createLocalJWKSet>;

  constructor(config: AssertionConfig) {
    this.#issuer = validateAssertionIdentifier("PORTICO_ASSERTION_ISSUER", config.issuer);
    this.#audience = validateAssertionIdentifier("PORTICO_ASSERTION_AUDIENCE", config.audience);
    if (config.keys.length === 0) {
      throw new ValidationError("assertion 模式至少需要一把公钥");
    }
    // 交给 jose 的只是规整过的公钥字段：每把钥匙都带死 alg，jose 选键时按 alg 过滤，
    // 杜绝"拿 P-256 公钥去验一个声称是别的算法的签名"。
    const keys: JWK[] = config.keys.map((key) => ({
      kty: key.kty,
      crv: key.crv,
      kid: key.kid,
      x: key.x,
      ...(key.y === undefined ? {} : { y: key.y }),
      alg: key.alg,
      use: "sig",
    }));
    this.#keySet = createLocalJWKSet({ keys });
  }

  async precheck(header: (name: string) => string): Promise<PrecheckResult> {
    try {
      await this.#verify(parseBearer(header(HDR_AUTHORIZATION)));
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        reason: unauthorizedReason(error),
        message: "未认证：缺少或无效的访问令牌",
        challenge: BEARER_CHALLENGE,
      };
    }
  }

  authenticate(headers: HeaderBag): Promise<AuthenticatedCaller> {
    let token: string;
    try {
      token = bearerToken(headers);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Unauthorized("未认证"));
    }
    return this.#verify(token);
  }

  async #verify(token: string): Promise<AuthenticatedCaller> {
    if (token === "") {
      throw new Unauthorized("缺少访问令牌", { details: { reason: "missing_token" } });
    }

    let payload: JWTPayload;
    let kid: unknown;
    try {
      const result = await jwtVerify(token, this.#keySet, {
        issuer: this.#issuer,
        audience: this.#audience,
        algorithms: [...ASSERTION_ALGORITHMS],
        typ: ASSERTION_TYP,
        clockTolerance: ASSERTION_CLOCK_TOLERANCE_SECONDS,
        maxTokenAge: MAX_ASSERTION_LIFETIME_SECONDS,
        requiredClaims: ["exp", "iat", "jti", "sub"],
      });
      payload = result.payload;
      kid = result.protectedHeader.kid;
    } catch (error) {
      // 不带 cause：只把原因类别往外传，jose 的错误对象不进入我们的错误链
      throw new Unauthorized("访问令牌无效", { details: { reason: assertionFailureReason(error) } });
    }

    return toCaller(payload, kid);
  }
}
