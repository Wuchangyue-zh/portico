/**
 * 认证模式的选择（认证设计 §3）。
 *
 * `PORTICO_AUTH_MODE` 选一种，**不支持同时开多种**：多种模式并存时会变成"哪种先通过
 * 就算哪种"，等于把最弱的那一种当成了整体的强度。
 *
 * 兼容规则：没设 `PORTICO_AUTH_MODE` 但设了 `PORTICO_GATEWAY_SECRET` 时按 `obot` 处理——
 * 这是认证接口抽出之前唯一的部署形态，现有部署不必改配置。两样都没设时拒绝启动，
 * 不替部署者挑一个默认的信任边界。
 */
import { ValidationError } from "../errors.ts";
import { ObotAuthenticator } from "../integrations/obot.ts";
import type { AuthMode, Authenticator } from "./authenticator.ts";
import type { AssertionPublicKey } from "./assertion.ts";
import { AssertionAuthenticator, parseAssertionKeys, validateAssertionIdentifier } from "./assertion.ts";
import type { DevTokenEntry } from "./dev-token.ts";
import { DevTokenAuthenticator, parseDevTokens, validateDevTokens } from "./dev-token.ts";
import { assertGatewaySecret } from "./secret.ts";

export type AuthConfig =
  | { readonly mode: "obot"; readonly gatewaySecret: string }
  | { readonly mode: "dev-token"; readonly tokens: Readonly<Record<string, DevTokenEntry>> }
  | {
      readonly mode: "assertion";
      readonly issuer: string;
      readonly audience: string;
      readonly keys: readonly AssertionPublicKey[];
    };

export const SUPPORTED_AUTH_MODES: readonly AuthMode[] = ["obot", "dev-token", "assertion"];

function isProduction(env: Readonly<Record<string, string | undefined>>): boolean {
  return env["PORTICO_ENV"] === "production";
}

/** 从环境变量读认证配置。任何不确定都按配置错误处理（由 main 以退出码 1 结束）。 */
export function readAuthConfigFromEnv(env: Readonly<Record<string, string | undefined>>): AuthConfig {
  const mode = (env["PORTICO_AUTH_MODE"] ?? "").trim();
  const gatewaySecret = env["PORTICO_GATEWAY_SECRET"] ?? "";

  if (mode === "") {
    if (gatewaySecret === "") {
      throw new ValidationError(
        "未配置 PORTICO_GATEWAY_SECRET。\n" +
          "该密钥必须在 Obot 的 MCP Server 配置中作为静态 header 一同设置，\n" +
          "用来证明请求确实来自网关——X-Obot-* 归属头本身没有签名。\n" +
          `不经 Obot 时请设置 PORTICO_AUTH_MODE（可选：${SUPPORTED_AUTH_MODES.join("、")}）。`,
      );
    }
    assertGatewaySecret(gatewaySecret);
    return { mode: "obot", gatewaySecret };
  }

  switch (mode) {
    case "obot": {
      if (gatewaySecret === "") {
        throw new ValidationError("PORTICO_AUTH_MODE=obot 需要配置 PORTICO_GATEWAY_SECRET");
      }
      assertGatewaySecret(gatewaySecret);
      return { mode: "obot", gatewaySecret };
    }
    case "dev-token": {
      if (isProduction(env)) {
        throw new ValidationError(
          "dev-token 模式只用于本地开发与演示；PORTICO_ENV=production 时拒绝启动",
        );
      }
      if (gatewaySecret !== "") {
        // 两种信任边界混在一份配置里，读配置的人会以为两者都生效
        throw new ValidationError(
          "PORTICO_AUTH_MODE=dev-token 时不要同时配置 PORTICO_GATEWAY_SECRET",
        );
      }
      const tokens = parseDevTokens(env["PORTICO_DEV_TOKENS"]);
      // 令牌表的结构错误应当在启动时暴露，而不是第一次请求时
      validateDevTokens(tokens);
      return { mode: "dev-token", tokens };
    }
    case "assertion": {
      if (gatewaySecret !== "") {
        throw new ValidationError(
          "PORTICO_AUTH_MODE=assertion 时不要同时配置 PORTICO_GATEWAY_SECRET",
        );
      }
      // 生产环境允许：这是钉钉 / 企业微信机器人场景的正式认证方式
      return {
        mode: "assertion",
        issuer: validateAssertionIdentifier("PORTICO_ASSERTION_ISSUER", env["PORTICO_ASSERTION_ISSUER"]),
        audience: validateAssertionIdentifier(
          "PORTICO_ASSERTION_AUDIENCE",
          env["PORTICO_ASSERTION_AUDIENCE"],
        ),
        keys: parseAssertionKeys(env["PORTICO_ASSERTION_PUBLIC_KEYS"]),
      };
    }
    default:
      throw new ValidationError(
        `不支持的 PORTICO_AUTH_MODE：${JSON.stringify(mode.slice(0, 32))}；` +
          `可选：${SUPPORTED_AUTH_MODES.join("、")}`,
      );
  }
}

export function createAuthenticator(config: AuthConfig): Authenticator {
  switch (config.mode) {
    case "obot":
      return new ObotAuthenticator(config.gatewaySecret);
    case "dev-token":
      return new DevTokenAuthenticator(config.tokens);
    case "assertion":
      return new AssertionAuthenticator(config);
  }
}
