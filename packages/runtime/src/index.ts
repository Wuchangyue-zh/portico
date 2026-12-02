/**
 * @portico/runtime —— 身份、策略、注册中心、网关、审计、MCP 服务。
 *
 * 错误类型只从 @portico/contract 重新导出（见 errors.ts），不在这里重新定义。
 */
export * from "./errors.ts";
export * from "./identity.ts";
export * from "./policy.ts";
// 策略来源与停用名单（Console 设计 §4 / §5）
export * from "./policy-source.ts";
export * from "./adapter.ts";
export * from "./registry.ts";
export * from "./gateway.ts";
// 幂等键的格式约束（D-34）：网关与 MCP schema 共用同一份定义
export * from "./idempotency.ts";
// 审计与幂等存储的接口 + 内存实现（持久化设计 §3）
export * from "./canonical.ts";
export * from "./audit-reason.ts";
export * from "./audit.ts";
export * from "./idempotency-store.ts";
export * from "./reconcile-operator.ts";
export * from "./reconcile.ts";

// Obot 归属头与身份桥（对应 mcp_adapter/attribution.py）
export * from "./integrations/obot.ts";

// 认证模式（认证设计 §3）：接口、dev-token、模式选择。secret.ts 经 mcp/server.ts 导出
export * from "./auth/authenticator.ts";
export * from "./auth/dev-token.ts";
export * from "./auth/assertion.ts";
export * from "./auth/factory.ts";

// MCP 服务（对应 mcp_adapter/server.py）：server 组装、HTTP 层、启动入口
export * from "./mcp/server.ts";
export * from "./mcp/http.ts";
export * from "./mcp/main.ts";
export * from "./mcp/forensics.ts";

export const PACKAGE_ID = "@portico/runtime" as const;
