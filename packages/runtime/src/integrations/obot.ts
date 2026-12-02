/**
 * 把 Obot 注入的调用人归属头翻译成 Portico 的 Actor。
 *
 * 这是整个适配器最关键的一层，因为它承接的是**唯一**可信的身份来源。
 *
 * Obot 对 remote / containerized 类型的 MCP Server 会注入这些头
 * （源码 apiclient/types/obotheaders.go 与 pkg/mcp/attribution/headers.go）：
 *
 *     X-Obot-User-Id         Obot 内部用户 ID
 *     X-Obot-User-Name       Obot 用户名
 *     X-Obot-User-Email      邮箱
 *     X-Obot-IDP-User-Id     企业 IdP 的主体 ID
 *     X-Obot-IDP-Groups      IdP 组声明，CSV、已排序去重
 *
 * **但这些头没有签名。** 所以适配器必须再加一道"确实来自网关"的证明：
 * 一个共享密钥头，由 Obot 的 MCP Server 配置里的静态 header 携带。
 * 这只是纵深防御的一层，**真正的边界是网络隔离**。
 *
 * 对应 poc-python-final:poc/src/portico_poc/mcp_adapter/attribution.py。
 */
import { createHash, timingSafeEqual } from "node:crypto";

// 从具体模块导入，不要从 index.ts：index 会再导出 mcp/http，而 http 依赖本文件，
// 走 index 会形成循环初始化（WATCHED_HEADERS 在 http 里读到 undefined）。
import { Unauthorized } from "../errors.ts";
import { Actor } from "../identity.ts";
import type { AuthenticatedCaller, Authenticator, PrecheckResult } from "../auth/authenticator.ts";
import { assertGatewaySecret } from "../auth/secret.ts";
import type { PolicySource } from "../policy-source.ts";

const NO_GROUPS: ReadonlySet<string> = new Set<string>();

export const HDR_USER_ID = "x-obot-user-id";
export const HDR_USER_NAME = "x-obot-user-name";
export const HDR_USER_EMAIL = "x-obot-user-email";
export const HDR_IDP_USER_ID = "x-obot-idp-user-id";
export const HDR_IDP_GROUPS = "x-obot-idp-groups";

/** 本适配器自己要求网关携带的证明头。 */
export const HDR_GATEWAY_SECRET = "x-portico-gateway-secret";

/** 需要检查重复的头（见 mcp/http.ts：Node 会把重复头用 ", " 合并）。 */
export const WATCHED_HEADERS = [
  HDR_GATEWAY_SECRET,
  HDR_USER_ID,
  HDR_USER_NAME,
  HDR_USER_EMAIL,
  HDR_IDP_USER_ID,
  HDR_IDP_GROUPS,
] as const;

/** 头值长度上限：正常归属头远小于这个数，超了就是异常请求。 */
export const MAX_HEADER_VALUE_LENGTH = 2048;

/**
 * Python `str.strip()` 的字符集。
 *
 * JS 的 `trim()` 不处理 `\x1c`–`\x1f`（文件分隔符那一段），所以这里手写同一集合。
 * 依据：CPython 的 `str.strip()` 无参时剥的是 `str.isspace()` 为真的字符。
 * 用码点判断而不是正则字面量：` `/` ` 在 JS 里是行终止符，
 * 直接写进正则字面量会把源码截断。
 */
function isPythonWhitespace(codePoint: number): boolean {
  return (
    (codePoint >= 0x09 && codePoint <= 0x0d) || // \t \n \v \f \r
    (codePoint >= 0x1c && codePoint <= 0x1f) || // 文件/组分隔符
    codePoint === 0x20 ||
    codePoint === 0x85 ||
    codePoint === 0xa0 ||
    codePoint === 0x1680 ||
    (codePoint >= 0x2000 && codePoint <= 0x200a) ||
    codePoint === 0x2028 ||
    codePoint === 0x2029 ||
    codePoint === 0x202f ||
    codePoint === 0x205f ||
    codePoint === 0x3000
  );
}

export function pythonStrip(text: string): string {
  const points = Array.from(text);
  let start = 0;
  let end = points.length;
  while (start < end && isPythonWhitespace(points[start]?.codePointAt(0) ?? 0)) {
    start += 1;
  }
  while (end > start && isPythonWhitespace(points[end - 1]?.codePointAt(0) ?? 0)) {
    end -= 1;
  }
  return points.slice(start, end).join("");
}

/**
 * 解析 CSV 一行，与 Python `csv.reader([line])` 的默认方言逐例一致（不是 RFC 4180）。
 *
 * 默认方言的关键行为：
 *   - 引号只在字段**开头**才有特殊含义，`a"b` 里的引号是普通字符；
 *   - `""` 在引号字段里表示一个引号，`"a""b"` → `a"b`；
 *   - 引号外出现的 `""` 原样保留：`a""b` → `a""b`；
 *   - 引号字段后面跟着别的字符时，多余部分被忽略：`"x" y` → `x y`（默认方言会跳过空白）；
 *   - 引号没闭合时，读到行尾就算结束：`"unterminated,b` → 一个字段 `unterminated,b`。
 *
 * 只支持单行（Obot 的组声明不会跨行）。
 *
 * **引号外的 CR/LF 一律拒绝（D-29）**：Python 的 `csv.reader` 在这种输入上抛
 * `csv.Error`（不是 PorticoError，在 Python 版里就是 500）。头值本来就不能
 * 含 CR/LF（HTTP 不许），所以经 HTTP 不可达；但 `parseGroups` 是导出 API，
 * 显式拒绝比让它带着换行往下走安全。比 Python 更严的一处：Python 把行尾的
 * CR/LF 当记录终止符接受（`"a,b\r"` → `['a','b']`），这里连行尾也拒绝。
 */
/** D-29：引号外的 CR/LF 一律拒绝。 */
function rejectRawNewline(char: string | undefined): void {
  if (char === "\r" || char === "\n") {
    throw new Unauthorized("组声明里出现换行符；CSV 值必须写成单行");
  }
}

export function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let index = 0;

  const readQuoted = (): string => {
    // 进入时 line[index] === '"'
    index += 1;
    let value = "";
    while (index < line.length) {
      const char = line[index];
      if (char === '"') {
        if (line[index + 1] === '"') {
          value += '"';
          index += 2;
          continue;
        }
        index += 1;
        return value;
      }
      value += char ?? "";
      index += 1;
    }
    // 引号未闭合：读到行尾结束，不报错（Python 的默认方言也不是严格模式）
    return value;
  };

  for (;;) {
    let field = "";
    if (line[index] === '"') {
      field = readQuoted();
      // 引号闭合后到分隔符之间的内容原样接上（Python 实测："x" y → "x y"、"a"b"c → ab"c"）
      while (index < line.length && line[index] !== ",") {
        rejectRawNewline(line[index]);
        field += line[index] ?? "";
        index += 1;
      }
    } else {
      while (index < line.length && line[index] !== ",") {
        rejectRawNewline(line[index]);
        field += line[index] ?? "";
        index += 1;
      }
    }

    fields.push(field);

    if (index >= line.length) {
      return fields;
    }
    index += 1; // 跳过逗号
    if (index >= line.length) {
      // 行尾逗号：Python 的 csv.reader 会补一个空字段
      fields.push("");
      return fields;
    }
  }
}

/** Obot 用 CSV 编码组声明（已排序去重）。空值返回空集合。 */
export function parseGroups(raw: string): ReadonlySet<string> {
  if (pythonStrip(raw) === "") {
    return new Set();
  }
  const rows = parseCsvLine(raw);
  const groups = new Set<string>();
  for (const field of rows) {
    const name = pythonStrip(field);
    if (name !== "") {
      groups.add(name);
    }
  }
  return groups;
}

/** 头名大小写不敏感；值可能是 string 或（被合并后的）string[]。 */
export type HeaderBag = Readonly<Record<string, string | string[] | undefined>>;

export function getHeader(headers: HeaderBag, name: string): string {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== lower) {
      continue;
    }
    if (Array.isArray(value)) {
      // 多值头只应是重复头，而重复头在 HTTP 层就被拒了。到这里说明调用方绕过了那一层，
      // 取第一个并继续没有意义——交给上层按"缺少/非法"处理更安全。
      return typeof value[0] === "string" ? value[0] : "";
    }
    return typeof value === "string" ? value : "";
  }
  return "";
}

/** 常数时间比较两个密钥；先各自 sha256，长度天然一致，不必再比长度。 */
export function secretMatches(presented: string, expected: string): boolean {
  const left = createHash("sha256").update(presented, "utf8").digest();
  const right = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(left, right);
}

/** 网关确认过的调用人归属。构造这个对象的唯一途径是 fromHeaders()。 */
export class CallerAttribution {
  readonly obotUserId: string;
  readonly userName: string;
  readonly email: string;
  readonly idpUserId: string;
  readonly groups: ReadonlySet<string>;

  private constructor(init: {
    readonly obotUserId: string;
    readonly userName: string;
    readonly email: string;
    readonly idpUserId: string;
    readonly groups: ReadonlySet<string>;
  }) {
    this.obotUserId = init.obotUserId;
    this.userName = init.userName;
    this.email = init.email;
    this.idpUserId = init.idpUserId;
    this.groups = init.groups;
  }

  /** 校验来源后解析归属。任何一步失败都拒绝，不降级。 */
  static fromHeaders(headers: HeaderBag, options: { gatewaySecret: string }): CallerAttribution {
    for (const name of WATCHED_HEADERS) {
      const value = getHeader(headers, name);
      if (value.length > MAX_HEADER_VALUE_LENGTH) {
        throw new Unauthorized("归属头过长，已拒绝", { details: { header: name } });
      }
    }

    const presented = getHeader(headers, HDR_GATEWAY_SECRET);
    if (presented === "") {
      throw new Unauthorized("缺少网关证明头；本适配器只接受来自 Obot 网关的请求", {
        details: { expected_header: HDR_GATEWAY_SECRET },
      });
    }
    if (!secretMatches(presented, options.gatewaySecret)) {
      throw new Unauthorized("网关证明头不匹配");
    }

    const userId = getHeader(headers, HDR_USER_ID);
    if (userId === "") {
      throw new Unauthorized(
        "缺少 X-Obot-User-Id；请确认该 MCP Server 在 Obot 中配置了 " +
          "injectObotHeaders，且 runtime 为 remote 或 containerized",
      );
    }

    return new CallerAttribution({
      obotUserId: userId,
      userName: getHeader(headers, HDR_USER_NAME),
      email: getHeader(headers, HDR_USER_EMAIL),
      idpUserId: getHeader(headers, HDR_IDP_USER_ID),
      groups: parseGroups(getHeader(headers, HDR_IDP_GROUPS)),
    });
  }
}

/** 一组 IdP 组对应的权限点与数据范围。 */
export class GroupPolicy {
  readonly permissions: ReadonlySet<string>;
  readonly scope: Readonly<Record<string, ReadonlySet<string>>>;

  constructor(init: {
    readonly permissions: Iterable<string>;
    readonly scope?: Readonly<Record<string, Iterable<string>>>;
  }) {
    this.permissions = new Set(init.permissions);
    this.scope = Object.fromEntries(
      Object.entries(init.scope ?? {}).map(([dimension, values]) => [dimension, new Set(values)]),
    );
  }
}

/**
 * CallerAttribution → Actor。
 *
 * 设计要点：
 *   - 权限与范围**全部**从 IdP 组推导，不读请求里的任何参数；
 *   - 未知组直接忽略（不给权限），而不是猜测；
 *   - 一个组都没匹配上 → 空权限空范围 → 后续 fail-closed 拒绝；
 *   - 归属里的 obotUserId 就是数据归属键（例如客户的 owner）。
 */
export class IdentityBridge {
  readonly #groupPolicies: Map<string, GroupPolicy>;
  readonly #orgId: string;
  /** 非 null 时组策略（以及 db 模式下的组成员关系）每次都从这里读。 */
  #source: PolicySource | null = null;

  /**
   * 从策略来源建身份桥（Console 设计 §4）。每次 resolve 都读来源的当前策略，
   * 所以刷新后的变更对下一次调用立即生效。
   *
   * 来源是 authoritative（db 模式）时，**调用方带来的组被忽略**，组成员关系只认库里的。
   */
  static fromSource(source: PolicySource, options: { orgId: string }): IdentityBridge {
    const bridge = new IdentityBridge({}, options);
    bridge.#source = source;
    return bridge;
  }

  constructor(groupPolicies: Readonly<Record<string, GroupPolicy>>, options: { orgId: string }) {
    // 用 Map 而不是普通对象：组名来自 IdP，`__proto__`、`constructor` 这类名字
    // 在普通对象上会命中原型链，凭空"匹配"上一个不存在的策略。
    this.#groupPolicies = new Map(Object.entries(groupPolicies));
    this.#orgId = options.orgId;
  }

  /** 只在测试与配置热更新时用：新增/覆盖一个组的策略。 */
  setGroupPolicy(name: string, policy: GroupPolicy): void {
    if (this.#source !== null) {
      throw new Error("身份桥的策略来自外部来源，不能直接修改");
    }
    this.#groupPolicies.set(name, policy);
  }

  resolve(attribution: CallerAttribution): Actor {
    return this.resolveCaller({
      subjectId: attribution.obotUserId,
      displayName: attribution.userName !== "" ? attribution.userName : attribution.obotUserId,
      groups: attribution.groups,
    });
  }

  /** 与认证模式无关的那一半：调用人 + 组 → Actor（认证设计 §5）。 */
  resolveCaller(caller: AuthenticatedCaller): Actor {
    const permissions = new Set<string>();
    const scope: Record<string, Set<string>> = Object.create(null) as Record<string, Set<string>>;

    const set = this.#source?.current() ?? null;
    const groupPolicies: ReadonlyMap<string, GroupPolicy> = set === null ? this.#groupPolicies : set.groups;
    // db 模式：组成员关系只认库里的，调用方（断言 / IdP 头）带来的组不算数
    const groups: ReadonlySet<string> =
      set?.authoritative === true ? (set.memberships.get(caller.subjectId) ?? NO_GROUPS) : caller.groups;

    for (const group of groups) {
      const policy = groupPolicies.get(group);
      if (policy === undefined) {
        continue; // 未知组不给任何权限
      }
      for (const permission of policy.permissions) {
        permissions.add(permission);
      }
      for (const [dimension, values] of Object.entries(policy.scope)) {
        const bucket = scope[dimension] ?? new Set<string>();
        for (const value of values) {
          bucket.add(value);
        }
        scope[dimension] = bucket;
      }
    }

    // 客户归属维度由调用人本人身份决定，不由组决定。
    // 关键：只有组里已声明 customer_owner 这个维度时才收紧为本人；
    // 若没有任何组授予该维度，就保持缺失——绝不能因为"是本人"就凭空补一个范围出来。
    if (Object.hasOwn(scope, "customer_owner")) {
      scope["customer_owner"] = new Set([caller.subjectId]);
    }

    return new Actor({
      subjectId: caller.subjectId,
      displayName: caller.displayName,
      orgId: this.#orgId,
      roles: groups,
      permissions,
      scope: Object.fromEntries(
        Object.entries(scope).filter(([, values]) => values.size > 0),
      ),
    });
  }
}

/**
 * `obot` 模式（认证设计 §3）：信任 Obot 注入的 x-obot-* 头，前提是带对了共享密钥。
 *
 * 行为与认证接口抽出之前**完全一致**：precheck 只验密钥（D-33），归属头在工具调用时
 * 由 {@link CallerAttribution.fromHeaders} 解析。
 */
export class ObotAuthenticator implements Authenticator {
  readonly mode = "obot" as const;
  readonly watchedHeaders: readonly string[] = WATCHED_HEADERS;
  readonly #gatewaySecret: string;

  constructor(gatewaySecret: string) {
    assertGatewaySecret(gatewaySecret);
    this.#gatewaySecret = gatewaySecret;
  }

  /** 供 PorticoMcpApp 的同步接口 actorFromHeaders 使用。 */
  attributionFromHeaders(headers: HeaderBag): CallerAttribution {
    return CallerAttribution.fromHeaders(headers, { gatewaySecret: this.#gatewaySecret });
  }

  precheck(header: (name: string) => string): Promise<PrecheckResult> {
    const presented = header(HDR_GATEWAY_SECRET);
    if (presented === "" || !secretMatches(presented, this.#gatewaySecret)) {
      return Promise.resolve({
        ok: false,
        reason: presented === "" ? "missing_gateway_secret" : "bad_gateway_secret",
        message: "未认证：缺少或错误的网关证明头",
      });
    }
    return Promise.resolve({ ok: true });
  }

  authenticate(headers: HeaderBag): Promise<AuthenticatedCaller> {
    try {
      const attribution = this.attributionFromHeaders(headers);
      return Promise.resolve({
        subjectId: attribution.obotUserId,
        displayName: attribution.userName !== "" ? attribution.userName : attribution.obotUserId,
        groups: attribution.groups,
      });
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Unauthorized("未认证"));
    }
  }
}

/** 给部署文档用：告诉运维在 Obot 的 MCP Server 配置里要勾哪些头。 */
export function describeExpectedHeaders(
  inject: readonly string[] = [HDR_USER_ID, HDR_IDP_GROUPS],
): Record<string, string> {
  const mapping: Record<string, string> = {
    [HDR_USER_ID]: "X-Obot-User-Id",
    [HDR_USER_NAME]: "X-Obot-User-Name",
    [HDR_USER_EMAIL]: "X-Obot-User-Email",
    [HDR_IDP_USER_ID]: "X-Obot-IDP-User-Id",
    [HDR_IDP_GROUPS]: "X-Obot-IDP-Groups",
  };
  return Object.fromEntries(
    Object.entries(mapping).filter(([key]) => inject.includes(key)),
  );
}
