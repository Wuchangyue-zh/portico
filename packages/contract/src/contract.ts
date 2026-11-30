/**
 * 能力契约的加载与校验。
 *
 * 契约是本项目的核心资产：它是唯一同时被"人"（业务 Owner 评审口径）、
 * "模型"（检索与选工具）、"网关"（鉴权与收紧参数）、"适配器"（执行与过滤）
 * 读到的同一份东西。所以它必须在注册时就校验，而不是运行期碰运气。
 *
 * 对应 poc-python-final:poc/src/portico_poc/contract.py。
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { AnySchema, ErrorObject, ValidateFunction } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";

import { InvalidContract, ValidationError } from "./errors.ts";

type RawContract = Readonly<Record<string, unknown>>;

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

// 与 Python 版 Path(__file__).resolve().parents[3] / "specs" 等价：
// packages/contract/src → packages/contract → packages → 仓库根。
// 将来若 tsc 产出 dist，目录深度不变，这条路径仍然成立。
const DEFAULT_SCHEMA_PATH = resolve(
  MODULE_DIR,
  "..",
  "..",
  "..",
  "specs",
  "capability.schema.json",
);

/**
 * Ajv 选项（契约本身的校验）：
 *   - 2020-12 方言，与 Python 版的 jsonschema Draft 2020-12 一致；
 *   - strict 打开，schema 写错时在编译期就炸，而不是被静默忽略；
 *   - D-01 / D-06：迁移期不校验 format。Python 的 jsonschema 默认只把 format
 *     当注释，因此这里卸载 format 校验（不加载 ajv-formats）以保持等价。
 *     不要复用 MCP SDK 自带的 ajv 实例——它的 dialect 与 format 配置不受我们控制。
 */
const AJV_OPTIONS = {
  allErrors: true,
  strict: true,
  // specs/ 不可改动，而契约 schema 在 allOf/then 里用 required 引用父级 properties 定义的字段
  // （例如 allOf/1/then 要求 idempotency）。Ajv 的 strictRequired 会把这种写法判成
  // schema 自身的错误。按要求只关这一条，其余 strict 检查保持开启。
  strictRequired: false,
  strictTypes: false,
  validateFormats: false,
} as const;

/**
 * 入参校验的 Ajv 选项。与契约校验刻意分开：
 *   - allErrors 关闭：入参来自模型，不可信。开 allErrors 会让一个恶意构造的对象
 *     触发大量错误收集（成本随错误数线性增长），而且 Python 版也只报第一个错误。
 *   - 其余选项沿用，保证 format 处理（D-01）与 strict 口径一致。
 */
const INPUT_AJV_OPTIONS = { ...AJV_OPTIONS, allErrors: false } as const;

/** 契约 schema 的路径。可用 PORTICO_CAPABILITY_SCHEMA 覆盖（与 Python 版同一机制）。 */
function schemaPath(): string {
  const override = process.env["PORTICO_CAPABILITY_SCHEMA"];
  return override !== undefined && override.length > 0 ? override : DEFAULT_SCHEMA_PATH;
}

function validator(): ValidateFunction {
  const schema = JSON.parse(readFileSync(schemaPath(), "utf8")) as AnySchema;
  // 每次新建：与 Python 版一致，环境变量覆盖在下次调用时立即生效。
  const ajv = new Ajv2020(AJV_OPTIONS);
  return ajv.compile(schema);
}

/**
 * Ajv 的 instancePath 是 JSON Pointer（"/a/b"）；Python 版用 "a/b"，根为 "<root>"。
 * 还原 ~1 → "/"、~0 → "~"（RFC 6901；顺序不能反，否则 "~01" 会被错解）。
 */
function pointerSegments(instancePath: string): string[] {
  if (instancePath === "") {
    return [];
  }
  const body = instancePath.startsWith("/") ? instancePath.slice(1) : instancePath;
  return body.split("/").map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"));
}

function toFieldPath(instancePath: string): string {
  const joined = pointerSegments(instancePath).join("/");
  // Python 版写的是 `"/".join(...) or "<root>"`：空路径与"键名为空字符串"都落到 <root>。
  return joined === "" ? "<root>" : joined;
}

/** 按 Unicode 码点比较。JS 的 `<` 比的是 UTF-16 码元，遇到星平面字符会与 Python 的 str 排序不一致。 */
function compareCodePoints(left: string, right: string): number {
  const a = Array.from(left);
  const b = Array.from(right);
  const shared = Math.min(a.length, b.length);
  for (let index = 0; index < shared; index += 1) {
    const x = a[index]?.codePointAt(0) ?? 0;
    const y = b[index]?.codePointAt(0) ?? 0;
    if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return a.length - b.length;
}

const NUMERIC_SEGMENT = /^\d+$/;

/** 沿数据往下走一段。父节点是数组时按数值取下标，否则按自有属性取。 */
function childAt(node: unknown, segment: string): unknown {
  if (Array.isArray(node)) {
    const index = NUMERIC_SEGMENT.test(segment) ? Number(segment) : Number.NaN;
    return Number.isInteger(index) ? node[index] : undefined;
  }
  if (node !== null && typeof node === "object" && Object.hasOwn(node, segment)) {
    return (node as Record<string, unknown>)[segment];
  }
  return undefined;
}

/**
 * 路径排序，对应 Python 的 `sorted(errors, key=lambda e: list(e.path))`：
 *   - 逐段比较；**父节点是数组**时该段是 int，按数值比；否则是 str，按码点比；
 *   - 前缀相同时段数少的排前面。
 *
 * 判断"这一段是不是下标"必须看数据，不能看段本身长得像不像数字：
 * 对象里的键 "10" 与 "9" 在 Python 里是字符串，按码点 "10" < "9"；
 * 只有数组下标才是 int，按数值 9 < 10。Ajv 的 instancePath 里两者都是字符串，
 * 单看段无法区分（C3-4）。
 *
 * 不能用 localeCompare：它受 locale 影响，`_`、`/`、大小写的顺序也都与码点不同。
 */
function comparePaths(left: string, right: string, data: unknown): number {
  const a = pointerSegments(left);
  const b = pointerSegments(right);
  const shared = Math.min(a.length, b.length);
  let node: unknown = data;
  for (let index = 0; index < shared; index += 1) {
    const x = a[index] ?? "";
    const y = b[index] ?? "";
    const result = Array.isArray(node) ? compareNumeric(x, y) : compareCodePoints(x, y);
    if (result !== 0) {
      return result;
    }
    node = childAt(node, x);
  }
  return a.length - b.length;
}

/** 数组下标按数值比较；万一某段不是数字（不该发生），退回码点比较，保证全序。 */
function compareNumeric(left: string, right: string): number {
  if (NUMERIC_SEGMENT.test(left) && NUMERIC_SEGMENT.test(right)) {
    return Number(left) - Number(right);
  }
  return compareCodePoints(left, right);
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) {
    return value;
  }
  Object.freeze(value);
  for (const key of Object.getOwnPropertyNames(value)) {
    deepFreeze((value as Record<string, unknown>)[key]);
  }
  return value;
}

/** 发现接口返回给模型的东西：只要够选工具，不要塞完整契约。 */
export interface CapabilitySummary {
  capability_id: string;
  version: string;
  display_name: string;
  description: string;
  business_domain: string;
  risk_level: string;
  side_effect: string;
  input_schema: RawContract;
}

/**
 * 一份校验过的能力契约。内部保留原始对象，对外暴露语义化访问器。
 *
 * 不拆成几十个字段的 dataclass，是因为契约会随版本演进加字段，
 * 而消费方真正需要的只是少数几个判断（能不能被发现、要不要收紧数据范围）。
 *
 * 不可变：构造时深拷贝并深度冻结，`withStatus` 返回副本。
 * 比 Python 版的 dataclass(frozen=True) 更严格——后者只冻结字段绑定，
 * 内层 dict 仍可被改。
 */
export class CapabilityContract {
  readonly raw: RawContract;

  constructor(raw: RawContract) {
    // 深拷贝后冻结：既保证不可变，也不把调用方传进来的对象一起冻上。
    this.raw = deepFreeze(structuredClone(raw));
  }

  #section(key: string): RawContract {
    return this.raw[key] as RawContract;
  }

  // ---- 标识 ----
  get capabilityId(): string {
    return this.raw["capability_id"] as string;
  }

  get version(): string {
    return this.raw["version"] as string;
  }

  get versionTuple(): readonly [number, number, number] {
    // 对应 Python 的 `tuple(int(p) for p in version.split("."))`：不是三段数字就直接报错，
    // 不能悄悄补 0——"1.0" 被当成 1.0.0 参与比较会改变 latest 的选择结果。
    const parts = this.version.split(".");
    const isNumeric = (part: string | undefined): boolean =>
      part !== undefined && /^(0|[1-9]\d*)$/.test(part);
    if (parts.length !== 3 || !parts.every(isNumeric)) {
      throw new TypeError(`契约 ${String(this.raw["capability_id"])} 的版本号不是三段数字：${this.version}`);
    }
    return [Number(parts[0]), Number(parts[1]), Number(parts[2])];
  }

  get status(): string {
    return (this.raw["status"] as string | undefined) ?? "draft";
  }

  get displayName(): string {
    return this.raw["display_name"] as string;
  }

  get description(): string {
    return this.raw["description"] as string;
  }

  // ---- 第一层：网关鉴权 ----
  get platformPermission(): string {
    return this.#section("permission")["platform_permission"] as string;
  }

  get additionalGrants(): ReadonlySet<string> {
    const grants = this.#section("permission")["additional_grants"] as
      | readonly string[]
      | undefined;
    return new Set(grants ?? []);
  }

  get requiresDataScope(): boolean {
    // 对应 Python 的 self.raw["permission"]["requires_data_scope"]（缺失即 KeyError）。
    // 不能写成 Boolean(...)：布尔化会把"没写"变成 false，等于默认放行。
    // policy 与 registry 都靠它做 fail-closed 判定，情况不明时必须炸，不能猜。
    const value = this.#section("permission")["requires_data_scope"];
    if (typeof value !== "boolean") {
      throw new TypeError(
        `契约 ${this.capabilityId} 的 permission.requires_data_scope 缺失或不是布尔值`,
      );
    }
    return value;
  }

  // ---- 第二层：数据范围 ----
  get scopeDimensions(): readonly string[] {
    return this.#section("data_scope")["dimensions"] as readonly string[];
  }

  get scopeEnforcedBy(): string {
    return this.#section("data_scope")["enforced_by"] as string;
  }

  // ---- 执行 ----
  get adapterRef(): string {
    return this.raw["adapter_ref"] as string;
  }

  get timeoutMs(): number {
    return Number(this.raw["timeout_ms"]);
  }

  get riskLevel(): string {
    return this.raw["risk_level"] as string;
  }

  get sideEffect(): string {
    return this.raw["side_effect"] as string;
  }

  get inputSchema(): RawContract {
    return this.raw["input_schema"] as RawContract;
  }

  get auditLevel(): string {
    return this.#section("audit_policy")["level"] as string;
  }

  get dataClassification(): string {
    return this.raw["data_classification"] as string;
  }

  get outputSchema(): RawContract {
    return this.raw["output_schema"] as RawContract;
  }

  // ---- Code Mode ----
  // 缺省一律按"不暴露"处理：未声明 code_mode 的能力只能被直接调用，
  // 与数据范围的 fail-closed 是同一个思路。
  get codeModeExposed(): boolean {
    const codeMode = this.raw["code_mode"] as RawContract | undefined;
    return Boolean(codeMode?.["exposed"] ?? false);
  }

  get maxCallsPerExecution(): number | null {
    if (!this.codeModeExposed) {
      return null;
    }
    const value = this.#section("code_mode")["max_calls_per_execution"];
    return value === undefined || value === null ? null : Number(value);
  }

  get resultVisibility(): string | null {
    if (!this.codeModeExposed) {
      // 未暴露给 Code Mode：可见性无从谈起，按"不适用"返回 null。
      return null;
    }
    // 已暴露时必须声明（schema 的 allOf 也这么要求）。缺失就炸，不用 null 掩盖——
    // 网关据它决定结果能不能原样回传给模型，猜错等于把受限数据送进模型上下文。
    const value = this.#section("code_mode")["result_visibility"];
    if (typeof value !== "string") {
      throw new TypeError(
        `契约 ${this.capabilityId} 暴露给 Code Mode 但未声明 code_mode.result_visibility`,
      );
    }
    return value;
  }

  // ---- 变更 ----
  /** 返回改了状态的副本。PoC 里用它在测试中把 draft 提升为 published。 */
  withStatus(status: string): CapabilityContract {
    return new CapabilityContract({ ...this.raw, status });
  }

  summary(): CapabilitySummary {
    return {
      capability_id: this.capabilityId,
      version: this.version,
      display_name: this.displayName,
      description: this.description,
      business_domain: this.raw["business_domain"] as string,
      risk_level: this.riskLevel,
      side_effect: this.sideEffect,
      input_schema: this.inputSchema,
    };
  }
}

/**
 * 按 specs/capability.schema.json 校验。失败抛 InvalidContract，附带字段路径。
 *
 * violations 的口径与 Python 版一致（D-10），只保证 path 列表、排序与违规数量等价：
 *   - 丢掉 `keyword === "if"` 的错误。Ajv 在 `if/then` 的 then 失败时会额外附带一条
 *     "must match \"then\" schema" 的 if 错误；jsonschema 只报真正的子错误。
 *   - 排序按路径逐段比较（见 comparePaths），不用 localeCompare。
 */
export function validateContract(data: RawContract): void {
  const validate = validator();
  if (validate(data)) {
    return;
  }

  const errors = (validate.errors ?? [])
    .filter((error: ErrorObject) => error.keyword !== "if")
    .sort((left: ErrorObject, right: ErrorObject) =>
      comparePaths(left.instancePath, right.instancePath, data),
    );
  const violations = errors.map((error) => ({
    path: toFieldPath(error.instancePath),
    message: error.message ?? "",
  }));

  throw new InvalidContract(`能力契约不合规，共 ${String(violations.length)} 处问题`, {
    details: { violations },
  });
}

export function loadContract(path: string): CapabilityContract {
  const data = JSON.parse(readFileSync(path, "utf8")) as RawContract;
  validateContract(data);
  return new CapabilityContract(data);
}

export function loadContracts(paths: Iterable<string>): CapabilityContract[] {
  return [...paths].map((path) => loadContract(path));
}

/**
 * 入参校验器的缓存。
 *
 * 注册中心在注册时预编译一次（编译失败说明契约写坏了，属于发布期错误），
 * 之后每次调用直接复用。用 WeakMap 以契约对象为键：契约是不可变的，
 * 同一个契约永远对应同一个校验器；契约被回收时缓存自动释放。
 */
const inputValidators = new WeakMap<CapabilityContract, ValidateFunction>();

/**
 * 编译并缓存契约的入参校验器。
 *
 * 每次编译都新建 Ajv 实例：同一实例重复编译带 `$id` 的 schema 会抛
 * "already exists"（契约的 input_schema 允许带 $id）。实例的开销只在注册时付一次。
 */
export function compileInputValidator(contract: CapabilityContract): ValidateFunction {
  const cached = inputValidators.get(contract);
  if (cached !== undefined) {
    return cached;
  }

  const ajv = new Ajv2020(INPUT_AJV_OPTIONS);
  // 契约是冻结的，交给 Ajv 之前先深拷贝，避免 Ajv 内部对 schema 的任何写入踩到冻结对象
  const validate = ajv.compile(structuredClone(contract.inputSchema) as AnySchema);
  inputValidators.set(contract, validate);
  return validate;
}

/**
 * 按契约的 inputSchema 校验入参。
 *
 * 注意：这里**不做**权限判断。入参合法不等于有权调用，两者是不同层的事，
 * 混在一起会让人以为"schema 过了就是安全的"。
 */
export function validateInput(contract: CapabilityContract, params: RawContract): void {
  const validate = compileInputValidator(contract);
  if (validate(params)) {
    return;
  }

  const first = validate.errors?.[0];
  const field = toFieldPath(first?.instancePath ?? "");
  throw new ValidationError(`入参不合法：${field} — ${first?.message ?? ""}`, {
    details: { field, capability_id: contract.capabilityId },
    cause: first,
  });
}
