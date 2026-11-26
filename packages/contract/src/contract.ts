/**
 * 能力契约的加载与校验。
 *
 * 契约是本项目的核心资产：它是唯一同时被"人"（业务 Owner 评审口径）、
 * "模型"（检索与选工具）、"网关"（鉴权与收紧参数）、"适配器"（执行与过滤）
 * 读到的同一份东西。所以它必须在注册时就校验，而不是运行期碰运气。
 *
 * 对应 poc/src/portico_poc/contract.py。
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { AnySchema, ValidateFunction } from "ajv";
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
 * Ajv 选项：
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

/** Ajv 的 instancePath 是 "/a/b" 形式；Python 版用 "a/b"，根为 "<root>"。 */
function toFieldPath(instancePath: string): string {
  return instancePath === "" ? "<root>" : instancePath.replace(/^\//, "");
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object") {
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
    const [major = 0, minor = 0, patch = 0] = this.version.split(".").map(Number);
    return [major, minor, patch];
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
    return Boolean(this.#section("permission")["requires_data_scope"]);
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
      return null;
    }
    const value = this.#section("code_mode")["result_visibility"] as string | undefined;
    return value ?? null;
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

/** 按 specs/capability.schema.json 校验。失败抛 InvalidContract，附带字段路径。 */
export function validateContract(data: RawContract): void {
  const validate = validator();
  if (validate(data)) {
    return;
  }

  const errors = [...(validate.errors ?? [])].sort((a, b) =>
    a.instancePath.localeCompare(b.instancePath),
  );
  const violations = errors.map((error) => ({
    path: toFieldPath(error.instancePath),
    message: error.message ?? "",
  }));

  throw new InvalidContract(`能力契约不合规，共 ${String(errors.length)} 处问题`, {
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
 * 按契约的 inputSchema 校验入参。
 *
 * 注意：这里**不做**权限判断。入参合法不等于有权调用，两者是不同层的事，
 * 混在一起会让人以为"schema 过了就是安全的"。
 */
export function validateInput(contract: CapabilityContract, params: RawContract): void {
  const ajv = new Ajv2020(AJV_OPTIONS);
  // 契约是冻结的，交给 Ajv 之前先深拷贝，避免 Ajv 内部对 schema 的任何写入踩到冻结对象
  const validate = ajv.compile(structuredClone(contract.inputSchema) as AnySchema);
  if (validate(params)) {
    return;
  }

  const first = validate.errors?.[0];
  const path = toFieldPath(first?.instancePath ?? "");
  throw new ValidationError(`入参不合法：${path} — ${first?.message ?? ""}`, {
    details: { field: path, capability_id: contract.capabilityId },
  });
}
