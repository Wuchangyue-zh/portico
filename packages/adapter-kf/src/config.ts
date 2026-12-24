/**
 * 从环境变量组装客服平台适配器。没配 PORTICO_KF_BASE_URL 时返回 null（不接这个系统）；
 * 配了一半（有地址没私钥）直接报错，不带着残缺配置启动。
 */
import { DelegationSigner } from "./delegation.ts";
import { KfHospitalSearchAdapter, normalizeKfBaseUrl } from "./hospital-search.ts";

export const DEFAULT_KF_AUDIENCE = "platform_management_api";

const ENV_BASE_URL = "PORTICO_KF_BASE_URL";
const ENV_SIGNING_KEY = "PORTICO_DELEGATION_SIGNING_KEY";
const ENV_AUDIENCE = "PORTICO_KF_AUDIENCE";
const ENV_ALLOW_INSECURE = "PORTICO_KF_ALLOW_INSECURE_URL";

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
    throw new Error(`设置了 ${ENV_BASE_URL} 就必须设置 ${ENV_SIGNING_KEY}（委托令牌私钥，P-256 JWK）`);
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
