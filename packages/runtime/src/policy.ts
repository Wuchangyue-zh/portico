/**
 * 策略判定：工具级授权 + 数据范围收紧。
 *
 * 这是"双层鉴权"的第一层。它回答两个问题，且只回答这两个：
 *
 *     1. 这个主体能不能调用这个能力？（权限点）
 *     2. 这个主体在能力声明的每个数据维度上，范围是什么？（用于收紧参数）
 *
 * 它**不回答**"这条订单该不该给他看"——那是第二层，由适配器或源系统执行。
 *
 * 对应 poc/src/portico_poc/policy.py。
 */
import type { CapabilityContract } from "@portico/contract";

import type { Actor } from "./identity.ts";

/** 排序后的、Python repr 风格的列表，用于把原因写清楚（顺序稳定，便于比对审计）。 */
function sortedList(values: Iterable<string>): string[] {
  return [...values].sort();
}

function pythonListRepr(values: readonly string[]): string {
  return `[${values.map((value) => `'${value}'`).join(", ")}]`;
}

export class PolicyDecision {
  readonly allowed: boolean;
  readonly reason: string;
  readonly effectiveParams: Readonly<Record<string, unknown>>;
  readonly dataScope: Readonly<Record<string, ReadonlySet<string>>>;

  constructor(init: {
    readonly allowed: boolean;
    readonly reason: string;
    readonly effectiveParams?: Readonly<Record<string, unknown>>;
    readonly dataScope?: Readonly<Record<string, ReadonlySet<string>>>;
  }) {
    this.allowed = init.allowed;
    this.reason = init.reason;
    this.effectiveParams = init.effectiveParams ?? {};
    this.dataScope = init.dataScope ?? {};
  }

  get denied(): boolean {
    return !this.allowed;
  }
}

function deny(reason: string): PolicyDecision {
  return new PolicyDecision({ allowed: false, reason });
}

/** 默认拒绝。任何一条不满足即拒绝，不做"部分放行"。 */
export function authorize(
  actor: Actor,
  contract: CapabilityContract,
  params: Readonly<Record<string, unknown>>,
): PolicyDecision {
  // ---- 1. 平台权限点 ----
  if (!actor.hasPermission(contract.platformPermission)) {
    return deny(`缺少平台权限点 ${contract.platformPermission}`);
  }

  const missing = sortedList(contract.additionalGrants).filter(
    (grant) => !actor.permissions.has(grant),
  );
  if (missing.length > 0) {
    return deny(`缺少附加权限点 ${missing.join(", ")}`);
  }

  // ---- 2. 数据范围收紧 ----
  const effectiveParams = { ...params };
  const dataScope: Record<string, ReadonlySet<string>> = {};

  if (contract.requiresDataScope) {
    for (const dimension of contract.scopeDimensions) {
      const allowedValues = actor.scopeOf(dimension);

      if (allowedValues.size === 0) {
        // fail-closed：拿不到范围就拒绝，绝不退化成"全量可见"
        return deny(`无法确定主体在 '${dimension}' 维度的数据范围，按 fail-closed 拒绝`);
      }

      dataScope[dimension] = allowedValues;

      if (!(dimension in params)) {
        // 未指定则按主体范围限定，由适配器按集合过滤
        continue;
      }

      const requested = params[dimension];
      const requestedSet = new Set<string>(
        typeof requested === "string"
          ? [requested]
          : Array.isArray(requested)
            ? requested.map((value) => String(value))
            : [String(requested)],
      );

      const outside = sortedList(requestedSet).filter((value) => !allowedValues.has(value));
      if (outside.length > 0) {
        // 显式请求越权范围：拒绝并说明，不做静默改写。
        // 静默改成自己有权的那部分会让用户以为是"查全了但没数据"，
        // 这比报错更危险。
        return deny(
          `请求的 ${dimension}=${pythonListRepr(outside)} ` +
            `超出授权范围 ${pythonListRepr(sortedList(allowedValues))}`,
        );
      }
    }
  }

  return new PolicyDecision({
    allowed: true,
    reason: "allow",
    effectiveParams,
    dataScope,
  });
}
