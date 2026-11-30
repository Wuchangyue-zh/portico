/**
 * @portico/runtime —— 身份、策略、注册中心、网关、审计、MCP 服务。
 *
 * 错误类型只从 @portico/contract 重新导出（见 errors.ts），不在这里重新定义。
 * MCP 服务（对应 mcp_adapter/server.py）在第 5 步移植。
 */
export * from "./errors.ts";
export * from "./identity.ts";
export * from "./policy.ts";
export * from "./adapter.ts";
export * from "./registry.ts";
export * from "./gateway.ts";

export const PACKAGE_ID = "@portico/runtime" as const;
