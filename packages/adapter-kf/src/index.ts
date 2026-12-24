/**
 * @portico/adapter-kf —— 客服平台管理 API 的适配器（首个真实模块）。
 */
export * from "./protocol.ts";
export * from "./delegation.ts";
export * from "./hospital-search.ts";
export * from "./config.ts";

export const PACKAGE_ID = "@portico/adapter-kf" as const;
