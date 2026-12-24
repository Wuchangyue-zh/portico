/**
 * 示例接线：把 mock ERP / CRM 适配器接到 MCP 服务上。
 *
 * 与 poc-python-final:poc/src/portico_poc/mcp_adapter/server.py 的 build_group_policies + PorticoMcpApp
 * 组装方式对应。放在 mock-legacy 而不是 runtime，是因为 runtime 不能依赖 mock 适配器。
 *
 * 这里的组策略是**示例**：真实部署时从企业 IdP 的组定义或配置中心加载。
 * 但结构是真的：一个组同时携带权限点和数据维度。
 */
import {
  AdapterRegistry,
  Auditor,
  MemoryIdempotencyStore,
  CapabilityRegistry,
  DEFAULT_TOOLS,
  GroupPolicy,
  IdentityBridge,
  LocalGateway,
  PolicyGuard,
  PorticoMcpApp,
  createAuthenticator,
} from "@portico/runtime";
import type { Adapter, AuditSink, AuthConfig, IdempotencyStore, PolicySource, ToolBinding } from "@portico/runtime";
import { loadContracts } from "@portico/contract";
import type { CapabilityContract } from "@portico/contract";

import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { MockCrmAdapter } from "../src/crm.ts";
import { MockErpAdapter } from "../src/erp.ts";

/** examples/mock-legacy/src → mock-legacy → examples → 仓库根。 */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const EXAMPLES = join(REPO_ROOT, "specs", "examples");

/**
 * IdP 组 → 权限与范围。
 *
 * 三个组刻意覆盖三种情况：能读能写、只能读、只有权限点但缺数据维度（fail-closed）。
 */
export function buildGroupPolicies(): Record<string, GroupPolicy> {
  return {
    "portico-sales-south": new GroupPolicy({
      permissions: ["erp.order.read", "crm.customer.read", "crm.customer.write"],
      scope: { region: ["south-china"], customer_owner: ["*"] },
    }),
    "portico-sales-north": new GroupPolicy({
      permissions: ["erp.order.read", "crm.customer.read", "crm.customer.write"],
      scope: { region: ["north-china"], customer_owner: ["*"] },
    }),
    "portico-readonly": new GroupPolicy({
      permissions: ["erp.order.read"],
      // 必须声明 region：erp.order.search 契约要求该维度，
      // 缺了它能力会被 fail-closed 隐藏——这是设计如此，不是 bug
      scope: { region: ["south-china"], customer_owner: ["*"] },
    }),
  };
}

export interface DemoAppOptions {
  /** obot 模式的网关共享密钥。给了 `auth` 时忽略。 */
  readonly gatewaySecret?: string;
  /** 认证配置（obot / dev-token）。优先于 gatewaySecret。 */
  readonly auth?: AuthConfig;
  readonly orgId?: string;
  /**
   * 审计与幂等的落点。缺省是内存实现（单机演示、单元测试）。
   * 用 Postgres 时由调用方（scripts/mcp-server.ts）注入，mock-legacy 不依赖
   * @portico/store-postgres，以免示例包把 pg 拖进来。
   */
  readonly stores?: {
    readonly audit: AuditSink;
    readonly idempotency: IdempotencyStore;
  };
  /**
   * 策略来源（Console 设计 §4）。缺省用代码里的 {@link buildGroupPolicies}，
   * 组成员关系由调用方带来；给了 db 来源时，员工、组、停用名单都以库为准。
   */
  readonly policy?: PolicySource;
  /**
   * 示例之外再接的真实系统（例如 @portico/adapter-kf）。mock-legacy 不依赖那些包，
   * 由调用方（scripts/mcp-server.ts）组装后传进来。
   */
  readonly extra?: ExtraCapabilities;
}

/** 额外接入的能力：契约、适配器、MCP 工具名，以及 code 模式下用的组。 */
export interface ExtraCapabilities {
  readonly contracts: readonly CapabilityContract[];
  readonly adapters: readonly Adapter[];
  readonly tools: readonly ToolBinding[];
  /** 只在 code 模式（没有 policy）下合并进示例组；db 模式的组以库为准。组名不能与示例组重复。 */
  readonly groups?: Readonly<Record<string, GroupPolicy>>;
}

function mergeGroups(
  base: Record<string, GroupPolicy>,
  extra: Readonly<Record<string, GroupPolicy>>,
): Record<string, GroupPolicy> {
  const merged: Record<string, GroupPolicy> = { ...base };
  for (const [name, group] of Object.entries(extra)) {
    if (Object.hasOwn(merged, name)) {
      throw new Error(`额外接入的组 ${name} 与示例组重名`);
    }
    merged[name] = group;
  }
  return merged;
}

/**
 * 组装一个可调用的示例服务：注册中心 + mock 适配器 + 网关 + 身份桥。
 *
 * 与 Python 的 PorticoMcpApp(gateway_secret=..., org_id=...) 等价，
 * 但所有调用都经 GatewayPort（D-17），因此有超时、有审计。
 */
/**
 * 示例的能力目录：两个示例契约，加上调用方额外接入的契约，全部按已发布注册。
 * Console 的能力页也用它（两边必须传同一批额外契约，否则 Console 看到的能力和 Runtime 不一致）。
 */
export function buildDemoRegistry(extraContracts: readonly CapabilityContract[] = []): CapabilityRegistry {
  const registry = new CapabilityRegistry();
  registry.registerAll(
    [
      ...loadContracts([
        join(EXAMPLES, "erp.order.search.json"),
        join(EXAMPLES, "crm.customer.update_note.json"),
      ]),
      ...extraContracts,
    ],
    { publish: true },
  );
  return registry;
}

export function createDemoApp(options: DemoAppOptions): PorticoMcpApp {
  const extra = options.extra;
  const registry = buildDemoRegistry(extra?.contracts ?? []);

  const adapters = new AdapterRegistry();
  adapters.register(new MockErpAdapter());
  adapters.register(new MockCrmAdapter());
  for (const adapter of extra?.adapters ?? []) {
    adapters.register(adapter);
  }

  const policy = options.policy;
  const gateway = new LocalGateway(
    registry,
    adapters,
    options.stores?.audit ?? new Auditor(),
    options.stores?.idempotency ?? new MemoryIdempotencyStore(),
    policy === undefined ? {} : { accessGuard: new PolicyGuard(policy) },
  );
  const orgId = options.orgId ?? "org-demo";
  const bridge =
    policy === undefined
      ? new IdentityBridge(mergeGroups(buildGroupPolicies(), extra?.groups ?? {}), { orgId })
      : IdentityBridge.fromSource(policy, { orgId });

  const credentials =
    options.auth !== undefined
      ? { authenticator: createAuthenticator(options.auth) }
      : { gatewaySecret: options.gatewaySecret ?? "" };

  return new PorticoMcpApp({
    gateway,
    registry,
    bridge,
    ...credentials,
    orgId: options.orgId ?? "org-demo",
    ...(extra === undefined ? {} : { tools: [...DEFAULT_TOOLS, ...extra.tools] }),
  });
}
