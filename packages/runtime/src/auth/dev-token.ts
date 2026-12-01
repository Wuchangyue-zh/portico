/**
 * `dev-token` 模式：本地开发与演示用的静态令牌表（认证设计 §3）。
 *
 * 只为一件事：不用部署 Obot、不用伪造 x-obot-* 头，也能在本机把整条链路跑起来。
 * **生产环境拒绝启动**（见 auth/factory.ts）。
 *
 * 配置：`PORTICO_DEV_TOKENS` 是一段 JSON，键是令牌，值是这个令牌代表的员工：
 *
 *     {"dev-token-south-0001": {"sub": "U-1001", "name": "华南销售", "groups": ["portico-sales-south"]}}
 *
 * 请求带 `Authorization: Bearer dev-token-south-0001`。身份**只**来自令牌：
 * 请求里的 x-obot-* 头在这个模式下一律不看。
 */
import { Unauthorized, ValidationError } from "../errors.ts";
import type { HeaderBag } from "../integrations/obot.ts";
import { secretMatches } from "../integrations/obot.ts";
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
import { MIN_SECRET_LENGTH } from "./secret.ts";

export interface DevTokenEntry {
  readonly sub: string;
  readonly name?: string;
  readonly groups?: readonly string[];
}

/** 令牌的字符集：与 Bearer b64token 一致，且不允许空白。 */
const TOKEN_PATTERN = /^[A-Za-z0-9\-._~+/]+=*$/;

/** 一张令牌表最多这么多条：这是演示用的，不是用户库。 */
export const MAX_DEV_TOKENS = 100;

const ENTRY_KEYS = new Set(["sub", "name", "groups"]);

interface Entry {
  readonly token: string;
  readonly caller: AuthenticatedCaller;
}

/**
 * 校验并规整令牌表。任何一条不合规都整体拒绝——宁可启动失败，也不要"跳过坏条目"。
 *
 * 错误信息里**只说第几条**，不回显令牌本身。
 */
function normalize(table: Readonly<Record<string, unknown>>): Entry[] {
  const entries = Object.entries(table);
  if (entries.length === 0) {
    throw new ValidationError("dev-token 令牌表为空");
  }
  if (entries.length > MAX_DEV_TOKENS) {
    throw new ValidationError(`dev-token 令牌表最多 ${String(MAX_DEV_TOKENS)} 条`);
  }

  return entries.map(([token, raw], index) => {
    const label = `第 ${String(index + 1)} 个令牌`;
    if (token.length < MIN_SECRET_LENGTH || !TOKEN_PATTERN.test(token)) {
      throw new ValidationError(
        `${label}不合规：至少 ${String(MIN_SECRET_LENGTH)} 个字符，只能用字母、数字与 - . _ ~ + / =`,
      );
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new ValidationError(`${label}的值必须是对象`);
    }
    const fields = raw as Record<string, unknown>;
    for (const key of Object.keys(fields)) {
      // 拒绝未知键：把 "groups" 写成 "group" 的笔误会悄悄变成"没有任何组"
      if (!ENTRY_KEYS.has(key)) {
        throw new ValidationError(`${label}含未知字段：${JSON.stringify(key.slice(0, 32))}`);
      }
    }
    const sub = fields["sub"];
    if (!isValidSubjectId(sub)) {
      throw new ValidationError(`${label}的 sub 不合规（1–128 位，字母、数字与 . _ @ : -）`);
    }
    const name = fields["name"];
    if (name !== undefined && (typeof name !== "string" || name.length > 128)) {
      throw new ValidationError(`${label}的 name 必须是不超过 128 个字符的字符串`);
    }
    const groups = fields["groups"] ?? [];
    if (!Array.isArray(groups) || groups.length > MAX_GROUPS || !groups.every(isValidGroupName)) {
      throw new ValidationError(`${label}的 groups 必须是组名字符串数组（最多 ${String(MAX_GROUPS)} 个）`);
    }

    return {
      token,
      caller: {
        subjectId: sub,
        displayName: typeof name === "string" && name !== "" ? name : sub,
        groups: new Set<string>(groups),
      },
    };
  });
}

/** 只校验结构，不建对象：启动期尽早暴露令牌表的错误。 */
export function validateDevTokens(table: Readonly<Record<string, unknown>>): void {
  normalize(table);
}

/** 从 `PORTICO_DEV_TOKENS` 的文本解析令牌表。不合法时不回显原文（里面全是令牌）。 */
export function parseDevTokens(text: string | undefined): Record<string, DevTokenEntry> {
  if (text === undefined || text.trim() === "") {
    throw new ValidationError(
      "PORTICO_AUTH_MODE=dev-token 需要配置 PORTICO_DEV_TOKENS（JSON：令牌 → {sub, name?, groups?}）",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ValidationError("PORTICO_DEV_TOKENS 不是合法的 JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ValidationError("PORTICO_DEV_TOKENS 必须是 JSON 对象（令牌 → 员工）");
  }
  // 结构校验在构造 DevTokenAuthenticator 时统一做，这里只保证是对象
  return parsed as Record<string, DevTokenEntry>;
}

export class DevTokenAuthenticator implements Authenticator {
  readonly mode = "dev-token" as const;
  readonly watchedHeaders: readonly string[] = [HDR_AUTHORIZATION];
  readonly #entries: readonly Entry[];

  constructor(table: Readonly<Record<string, DevTokenEntry>> | Readonly<Record<string, unknown>>) {
    this.#entries = normalize(table);
  }

  precheck(header: (name: string) => string): Promise<PrecheckResult> {
    try {
      this.#match(parseBearer(header(HDR_AUTHORIZATION)));
      return Promise.resolve({ ok: true });
    } catch (error) {
      return Promise.resolve({
        ok: false,
        reason: unauthorizedReason(error),
        message: "未认证：缺少或无效的访问令牌",
        challenge: BEARER_CHALLENGE,
      });
    }
  }

  authenticate(headers: HeaderBag): Promise<AuthenticatedCaller> {
    try {
      return Promise.resolve(this.#match(bearerToken(headers)));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Unauthorized("未认证"));
    }
  }

  /**
   * 逐条常数时间比较，**比完所有条目**再下结论：命中后立刻 break 会让
   * "第几条命中"通过耗时泄露出去。
   */
  #match(token: string): AuthenticatedCaller {
    if (token === "") {
      throw new Unauthorized("缺少访问令牌", { details: { reason: "missing_token" } });
    }
    let matched: AuthenticatedCaller | undefined;
    for (const entry of this.#entries) {
      if (secretMatches(token, entry.token) && matched === undefined) {
        matched = entry.caller;
      }
    }
    if (matched === undefined) {
      throw new Unauthorized("访问令牌无效", { details: { reason: "bad_token" } });
    }
    return matched;
  }
}
