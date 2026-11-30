/**
 * 身份与权限目录。
 *
 * 这里有一个刻意的设计选择，是整个 PoC 最想验证的东西之一：
 *
 *     **令牌里只放"你是谁"，不放"你能干什么"。**
 *
 * 真实 OIDC 令牌通常把权限声明（claims）塞进 payload，一旦签发就无法收回——
 * 员工离职或授权被撤销后，那个令牌在过期前依然有效。BR-004 要求撤销立即生效，
 * 所以权限与数据范围必须在每次调用时从服务端目录重新解析。
 *
 * 对应 poc/src/portico_poc/identity.py。
 */
import { createHmac, timingSafeEqual } from "node:crypto";

import { Unauthorized } from "./errors.ts";

/** HMAC 密钥。字符串按 UTF-8 编码，与 Python 的 bytes 等价。 */
export type Secret = string | Uint8Array;

const EMPTY_SCOPE: ReadonlySet<string> = new Set<string>();

function base64url(raw: Uint8Array | string): string {
  // Buffer 的 base64url 本身不带填充，与 Python 版 rstrip("=") 的结果一致。
  return Buffer.from(raw).toString("base64url");
}

function unbase64url(text: string): string {
  return Buffer.from(text, "base64url").toString("utf8");
}

function epochSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/** 角色 = 一组权限点 + 一组数据范围。 */
export class Role {
  readonly name: string;
  readonly permissions: ReadonlySet<string>;
  /** 例如 { region: {"south-china"}, customer_owner: {"U-1001"} }。维度名须与契约一致。 */
  readonly scope: Readonly<Record<string, ReadonlySet<string>>>;

  constructor(
    name: string,
    permissions: Iterable<string>,
    scope: Readonly<Record<string, Iterable<string>>> = {},
  ) {
    this.name = name;
    this.permissions = new Set(permissions);
    this.scope = Object.fromEntries(
      Object.entries(scope).map(([dimension, values]) => [dimension, new Set(values)]),
    );
  }
}

/**
 * 一次调用中的可信主体。只可能由 IdentityProvider.authenticate 构造。
 *
 * 适配器可以读 ctx.actor 来决定过滤条件，但绝不能从 params 里读 actor 相关字段——
 * params 是模型生成的，actor 是网关验证过的，两者不可混淆。
 */
export class Actor {
  readonly subjectId: string;
  readonly displayName: string;
  readonly orgId: string;
  readonly roles: ReadonlySet<string>;
  readonly permissions: ReadonlySet<string>;
  readonly scope: Readonly<Record<string, ReadonlySet<string>>>;

  constructor(init: {
    readonly subjectId: string;
    readonly displayName: string;
    readonly orgId: string;
    readonly roles: Iterable<string>;
    readonly permissions: Iterable<string>;
    readonly scope: Readonly<Record<string, Iterable<string>>>;
  }) {
    this.subjectId = init.subjectId;
    this.displayName = init.displayName;
    this.orgId = init.orgId;
    this.roles = new Set(init.roles);
    this.permissions = new Set(init.permissions);
    this.scope = Object.fromEntries(
      Object.entries(init.scope).map(([dimension, values]) => [dimension, new Set(values)]),
    );
  }

  scopeOf(dimension: string): ReadonlySet<string> {
    return this.scope[dimension] ?? EMPTY_SCOPE;
  }

  hasPermission(permission: string): boolean {
    return this.permissions.has(permission);
  }
}

interface SubjectIdentity {
  readonly displayName: string;
  readonly orgId: string;
}

/**
 * 组织目录：谁是谁、谁有什么角色、谁被撤销了什么。
 *
 * 真实实现对接企业 IdP / HR 系统；这里的规则保持一致：
 *   - 权限取并集（一个员工可能身兼多角色）
 *   - 数据范围按维度取并集
 *   - 并集只加不减 —— 所以"多给一个角色不该意外放宽写权限"必须靠测试守住（P02）
 */
export class Directory {
  readonly #roles = new Map<string, Role>();
  readonly #assignments = new Map<string, Set<string>>();
  readonly #subjects = new Map<string, SubjectIdentity>();

  defineRole(
    name: string,
    options: {
      readonly permissions: Iterable<string>;
      readonly scope?: Readonly<Record<string, Iterable<string>>>;
    },
  ): Role {
    const role = new Role(name, options.permissions, options.scope ?? {});
    this.#roles.set(name, role);
    return role;
  }

  registerSubject(subjectId: string, identity: { displayName: string; orgId: string }): void {
    this.#subjects.set(subjectId, { displayName: identity.displayName, orgId: identity.orgId });
  }

  assign(subjectId: string, ...roleNames: string[]): void {
    for (const name of roleNames) {
      if (!this.#roles.has(name)) {
        throw new Error(`未定义的角色：${name}`);
      }
    }
    const held = this.#assignments.get(subjectId) ?? new Set<string>();
    for (const name of roleNames) {
      held.add(name);
    }
    this.#assignments.set(subjectId, held);
  }

  /** 撤销授权。下一次调用立即生效，因为权限不来自令牌。 */
  revoke(subjectId: string, ...roleNames: string[]): void {
    const held = this.#assignments.get(subjectId);
    if (held === undefined) {
      return;
    }
    for (const name of roleNames) {
      held.delete(name);
    }
  }

  hasSubject(subjectId: string): boolean {
    return this.#subjects.has(subjectId);
  }

  /** 签发令牌时取主体的默认组织。未登记即拒绝，与 resolve 的口径一致。 */
  orgIdOf(subjectId: string): string {
    const identity = this.#subjects.get(subjectId);
    if (identity === undefined) {
      throw new Unauthorized("主体未在组织目录中登记");
    }
    return identity.orgId;
  }

  resolve(subjectId: string): Actor {
    const identity = this.#subjects.get(subjectId);
    if (identity === undefined) {
      throw new Unauthorized("主体未在组织目录中登记");
    }

    const roleNames = new Set(this.#assignments.get(subjectId) ?? []);
    const permissions = new Set<string>();
    const scopeUnion: Record<string, Set<string>> = {};

    for (const name of roleNames) {
      const role = this.#roles.get(name);
      if (role === undefined) {
        // assign 已经挡过未定义角色；真出现说明目录内部被绕过修改了
        throw new Error(`未定义的角色：${name}`);
      }
      for (const permission of role.permissions) {
        permissions.add(permission);
      }
      for (const [dimension, values] of Object.entries(role.scope)) {
        const union = scopeUnion[dimension] ?? new Set<string>();
        for (const value of values) {
          union.add(value);
        }
        scopeUnion[dimension] = union;
      }
    }

    return new Actor({
      subjectId,
      displayName: identity.displayName,
      orgId: identity.orgId,
      roles: roleNames,
      permissions,
      scope: scopeUnion,
    });
  }
}

/**
 * 签令牌、验令牌。
 *
 * 真实系统用企业 IdP 签发的 OIDC ID Token / Access Token；这里用 HMAC 模拟同样的
 * 安全性质：签名不可伪造、载荷可读不可改、有有效期。刻意**不做**的事：把权限写进载荷。
 */
export class IdentityProvider {
  readonly #directory: Directory;
  readonly #secret: Secret;

  constructor(directory: Directory, secret: Secret) {
    this.#directory = directory;
    this.#secret = secret;
  }

  #sign(signingInput: string): string {
    return base64url(createHmac("sha256", this.#secret).update(signingInput, "ascii").digest());
  }

  issue(subjectId: string, options: { orgId?: string; ttlS?: number } = {}): string {
    if (!this.#directory.hasSubject(subjectId)) {
      throw new Unauthorized("主体未在组织目录中登记，无法签发令牌");
    }
    const now = epochSeconds();
    const payload = {
      sub: subjectId,
      org: options.orgId ?? this.#directory.orgIdOf(subjectId),
      iat: now,
      exp: now + (options.ttlS ?? 900),
    };
    const headerB64 = base64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
    const payloadB64 = base64url(JSON.stringify(payload));
    const signature = this.#sign(`${headerB64}.${payloadB64}`);
    return `${headerB64}.${payloadB64}.${signature}`;
  }

  /** 验签 → 查有效期 → 从目录重新解析权限。任何一步不过都拒绝。 */
  authenticate(token: string): Actor {
    const parts = token.split(".");
    if (token === "" || parts.length !== 3) {
      throw new Unauthorized("令牌格式非法");
    }

    const headerB64 = parts[0] ?? "";
    const payloadB64 = parts[1] ?? "";
    const signature = parts[2] ?? "";
    const expected = Buffer.from(this.#sign(`${headerB64}.${payloadB64}`), "utf8");
    const provided = Buffer.from(signature, "utf8");

    // 用常数时间比较，避免通过响应时间差逐字节猜签名。
    // timingSafeEqual 在长度不等时会抛异常，所以先单独判长度（顺序不能反）。
    if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
      throw new Unauthorized("令牌签名校验失败");
    }

    let payload: unknown;
    try {
      payload = JSON.parse(unbase64url(payloadB64));
    } catch (cause) {
      throw new Unauthorized("令牌载荷无法解析", { cause });
    }

    if (typeof payload !== "object" || payload === null || !("sub" in payload)) {
      throw new Unauthorized("令牌缺少主体标识");
    }

    const claims = payload as Record<string, unknown>;
    if (Number(claims["exp"] ?? 0) <= epochSeconds()) {
      throw new Unauthorized("令牌已过期");
    }

    // 关键：权限与数据范围在此时才取，令牌里没有
    return this.#directory.resolve(String(claims["sub"]));
  }
}
