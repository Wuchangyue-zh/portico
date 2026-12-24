/**
 * 从环境变量组装客服平台的接入：适配器、契约、MCP 工具、code 模式的示例组。
 *
 * 没配 PORTICO_KF_BASE_URL 时返回 null（不接这个系统）；配了一半（有地址没私钥）直接报错，
 * 不带着残缺配置启动。
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { loadContracts } from "@portico/contract";
import type { CapabilityContract } from "@portico/contract";
import { GroupPolicy } from "@portico/runtime";
import type { Adapter, ToolBinding } from "@portico/runtime";

import { DelegationSigner } from "./delegation.ts";
import { HOSPITAL_SEARCH, KfHospitalSearchAdapter, normalizeKfBaseUrl } from "./hospital-search.ts";

export const DEFAULT_KF_AUDIENCE = "platform_management_api";

/** 能用 kf.hospital.search 需要的平台权限点（与契约 permission.platform_permission 一致）。 */
export const KF_HOSPITAL_PERMISSION = "kf.hospital.read";

/**
 * code 模式下的示例组：只给查医院的权限，不配任何数据维度（范围由客服平台决定）。
 * db 模式不用它：在 Console 里建组、勾 kf.hospital.read 即可。
 */
export const KF_DEMO_GROUP = "portico-kf-hospital";

/** 本包自带的能力契约文件。 */
export const KF_CONTRACT_FILES: readonly string[] = [
  join(dirname(fileURLToPath(import.meta.url)), "..", "contracts", "kf.hospital.search.json"),
];

export const KF_TOOLS: readonly ToolBinding[] = [
  {
    toolName: "kf_hospital_search",
    capabilityId: HOSPITAL_SEARCH,
    description:
      "查询当前员工在客服平台有权查看的医院（业务员看自己负责的、客服看本省、管理员看全部）。" +
      "可按医院名称（包含）、省份、医院等级（按开头匹配，“二级”即所有二级医院）筛选，最多返回 50 家，不含电话等联系方式。" +
      "truncated 为 true 表示还有更多，请让员工缩小条件，不要反复调用。",
  },
];

const ENV_BASE_URL = "PORTICO_KF_BASE_URL";
const ENV_SIGNING_KEY = "PORTICO_DELEGATION_SIGNING_KEY";
const ENV_AUDIENCE = "PORTICO_KF_AUDIENCE";
const ENV_ALLOW_INSECURE = "PORTICO_KF_ALLOW_INSECURE_URL";

export function loadKfContracts(): CapabilityContract[] {
  return loadContracts(KF_CONTRACT_FILES);
}

export function kfGroupPolicies(): Record<string, GroupPolicy> {
  return { [KF_DEMO_GROUP]: new GroupPolicy({ permissions: [KF_HOSPITAL_PERMISSION] }) };
}

/** 环境变量里是否打算接客服平台（Console 只需要知道这个，不需要私钥）。 */
export function kfEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  return (env[ENV_BASE_URL] ?? "") !== "";
}

export async function kfAdapterFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): Promise<KfHospitalSearchAdapter | null> {
  const rawUrl = env[ENV_BASE_URL] ?? "";
  if (rawUrl === "") {
    return null;
  }
  const baseUrl = normalizeKfBaseUrl(rawUrl, env[ENV_ALLOW_INSECURE] === "1");
  const rawKey = env[ENV_SIGNING_KEY] ?? "";
  if (rawKey === "") {
    throw new Error(`设置了 ${ENV_BASE_URL} 就必须设置 ${ENV_SIGNING_KEY}（委托令牌私钥，用 pnpm delegation:keygen 生成）`);
  }
  let jwk: unknown;
  try {
    jwk = JSON.parse(rawKey);
  } catch {
    throw new Error(`${ENV_SIGNING_KEY} 不是合法的 JSON`);
  }
  const signer = await DelegationSigner.fromPrivateJwk(jwk, {
    audience: env[ENV_AUDIENCE] ?? DEFAULT_KF_AUDIENCE,
  });
  return new KfHospitalSearchAdapter({ baseUrl, signer });
}

/** 交给 createDemoApp({ extra }) 的那一包。 */
export interface KfExtra {
  readonly contracts: readonly CapabilityContract[];
  readonly adapters: readonly Adapter[];
  readonly tools: readonly ToolBinding[];
  readonly groups: Readonly<Record<string, GroupPolicy>>;
  readonly endpoint: string;
}

export async function kfExtraFromEnv(env: Readonly<Record<string, string | undefined>>): Promise<KfExtra | null> {
  const adapter = await kfAdapterFromEnv(env);
  if (adapter === null) {
    return null;
  }
  return {
    contracts: loadKfContracts(),
    adapters: [adapter],
    tools: KF_TOOLS,
    groups: kfGroupPolicies(),
    endpoint: adapter.endpoint,
  };
}
