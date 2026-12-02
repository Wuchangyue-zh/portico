/**
 * 能力注册中心。
 *
 * 职责边界很窄，但有一条很容易做错的规则：
 *
 *     **发现即鉴权。**
 *
 * 能力目录不能"先全量返回，再在调用时拦"，因为元数据本身就是信息
 * （能力名、字段名、枚举值足以还原业务结构）。未授权的能力必须从目录里消失，
 * 而不是召唤时被拒。
 *
 * 对应 poc-python-final:poc/src/portico_poc/registry.py。
 */
import type { CapabilityContract, CapabilitySummary } from "@portico/contract";
import { compileInputValidator, validateContract } from "@portico/contract";
import type { ValidateFunction } from "ajv";

import { InvalidContract } from "./errors.ts";
import { IDEMPOTENCY_KEY_PARAM } from "./idempotency.ts";
import type { Actor } from "./identity.ts";

export class RegistryEntry {
  readonly contract: CapabilityContract;
  readonly adapterReady: boolean;

  constructor(contract: CapabilityContract, adapterReady = true) {
    this.contract = contract;
    this.adapterReady = adapterReady;
  }
}

export class CapabilityRegistry {
  // (capability_id, version) -> entry。用不可打印字符分隔，避免 ID 内容影响合成键。
  readonly #entries = new Map<string, RegistryEntry>();
  // 注册时预编译的入参校验器。契约对象不可变，所以键就是对象本身。
  readonly #validators = new Map<CapabilityContract, ValidateFunction>();

  static #key(capabilityId: string, version: string): string {
    return `${capabilityId}\u0000${version}`;
  }

  /** 注册并校验。同一 id+version 不允许重复注册——变更必须升版本。 */
  register(contract: CapabilityContract, options: { adapterReady?: boolean } = {}): void {
    validateContract(contract.raw);

    const key = CapabilityRegistry.#key(contract.capabilityId, contract.version);
    if (this.#entries.has(key)) {
      throw new InvalidContract(
        `能力 ${contract.capabilityId}@${contract.version} 已注册；` +
          "修改契约必须提升版本号，不能覆盖已发布版本",
      );
    }

    // 预编译入参校验器：schema 写坏属于发布期错误，不能等到第一次调用才炸。
    // 也避免把编译开销摊到每一次调用上。
    try {
      this.#validators.set(contract, compileInputValidator(contract));
    } catch (cause) {
      throw new InvalidContract(
        `能力 ${contract.capabilityId}@${contract.version} 的 input_schema 无法编译为校验器`,
        { cause },
      );
    }

    // D-34：idempotency_key 是传输层参数，不属于业务契约。契约里声明它会被静默覆盖
    // 并剥离，让调用方以为传了个业务字段——发布期直接拒绝，别等到运行期猜。
    const declaredProperties = contract.inputSchema["properties"];
    if (
      declaredProperties !== null &&
      typeof declaredProperties === "object" &&
      Object.hasOwn(declaredProperties, IDEMPOTENCY_KEY_PARAM)
    ) {
      throw new InvalidContract(
        `能力 ${contract.capabilityId}@${contract.version} 的 input_schema 声明了 ` +
          `${IDEMPOTENCY_KEY_PARAM}；该字段由传输层提供，契约不得声明`,
      );
    }

    this.#entries.set(key, new RegistryEntry(contract, options.adapterReady ?? true));
  }

  registerAll(contracts: Iterable<CapabilityContract>, options: { publish?: boolean } = {}): void {
    for (const contract of contracts) {
      this.register((options.publish ?? false) ? contract.withStatus("published") : contract);
    }
  }

  /** 全部已注册的契约（含未发布的），按 capability_id、version 排序。Console 的能力目录用。 */
  all(): CapabilityContract[] {
    return [...this.#entries.values()]
      .sort((left, right) => RegistryEntryOrder.compare(left, right))
      .map((entry) => entry.contract);
  }

  versions(capabilityId: string): CapabilityContract[] {
    return [...this.#entries.values()]
      .filter((entry) => entry.contract.capabilityId === capabilityId)
      .sort((left, right) => RegistryEntryOrder.compare(left, right))
      .map((entry) => entry.contract);
  }

  /**
   * 不指定版本时调用的那个版本：**已发布版本里的最高版本**；一个已发布的都没有时，才退回全部版本里的最高版本
   * （这时它必然不可发现，调用方会按"不存在或无权访问"处理）。
   *
   * 第 10 轮复核 R10-06：原来不看发布状态，只要注册了一个更高的草稿版本（例如 1.3.0 草稿 + 1.2.0 已发布），
   * 调用就会选中草稿并因不可发现而拒绝，已发布的 1.2.0 永远调不到；tools/list 也会展示草稿的 schema。
   */
  latest(capabilityId: string): CapabilityContract | null {
    const candidates = this.versions(capabilityId);
    const highest = (list: readonly CapabilityContract[]): CapabilityContract | null => {
      let best: CapabilityContract | null = null;
      for (const candidate of list) {
        if (best === null || compareVersionTuple(candidate.versionTuple, best.versionTuple) > 0) {
          best = candidate;
        }
      }
      return best;
    };
    return highest(candidates.filter((contract) => contract.status === "published")) ?? highest(candidates);
  }

  get(capabilityId: string, version: string): CapabilityContract | null {
    return this.#entries.get(CapabilityRegistry.#key(capabilityId, version))?.contract ?? null;
  }

  /** 注册时预编译好的校验器；契约没走过 register 时按需编译（与 Python 一致）。 */
  inputValidator(contract: CapabilityContract): ValidateFunction {
    const cached = this.#validators.get(contract);
    if (cached !== undefined) {
      return cached;
    }
    const compiled = compileInputValidator(contract);
    this.#validators.set(contract, compiled);
    return compiled;
  }

  // ---- 鉴权：发现与调用共用同一判定 ----

  /** 这个主体能不能"看见"这个能力。看不见 = 不能调。 */
  canDiscover(actor: Actor, contract: CapabilityContract): boolean {
    if (contract.status !== "published") {
      return false;
    }

    if (!actor.hasPermission(contract.platformPermission)) {
      return false;
    }

    for (const grant of contract.additionalGrants) {
      if (!actor.permissions.has(grant)) {
        return false;
      }
    }

    // fail-closed：声明需要数据范围，但主体在任何维度上都是空范围 → 不暴露。
    // 少了这条，一个"有权限点但没有数据归属"的主体就会看到能力并以全量范围调用。
    if (contract.requiresDataScope) {
      const hasAnyScope = contract.scopeDimensions.some((dimension) => {
        return actor.scopeOf(dimension).size > 0;
      });
      if (!hasAnyScope) {
        return false;
      }
    }

    return true;
  }

  discover(actor: Actor): CapabilitySummary[] {
    return this.versionsForActor(actor).map((contract) => contract.summary());
  }

  /** 每个 capability_id 只取对当前主体可见的最高版本。 */
  versionsForActor(actor: Actor): CapabilityContract[] {
    const best = new Map<string, CapabilityContract>();
    for (const entry of this.#entries.values()) {
      if (!this.canDiscover(actor, entry.contract)) {
        continue;
      }
      const capabilityId = entry.contract.capabilityId;
      const current = best.get(capabilityId);
      if (
        current === undefined ||
        compareVersionTuple(entry.contract.versionTuple, current.versionTuple) > 0
      ) {
        best.set(capabilityId, entry.contract);
      }
    }
    return [...best.entries()]
      .sort(([left], [right]) => compareStrings(left, right))
      .map(([, contract]) => contract);
  }
}

function compareStrings(left: string, right: string): number {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
}

function compareVersionTuple(
  left: readonly [number, number, number],
  right: readonly [number, number, number],
): number {
  for (let index = 0; index < 3; index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) {
      return difference;
    }
  }
  return 0;
}

/** 对应 Python 的 `sorted(self._entries.items())`：先比 capability_id，再比 version 字符串。 */
const RegistryEntryOrder = {
  compare(left: RegistryEntry, right: RegistryEntry): number {
    const byId = compareStrings(left.contract.capabilityId, right.contract.capabilityId);
    return byId !== 0 ? byId : compareStrings(left.contract.version, right.contract.version);
  },
};
