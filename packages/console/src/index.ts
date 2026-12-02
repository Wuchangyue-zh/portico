/**
 * @portico/console —— 管理界面（docs/Portico-Console设计-2026-12-02.md）。
 *
 * 第一阶段（C1）：审计查看（只读）、一次性登录链接、Console 角色与操作审计。
 * 员工与组、权限矩阵、授权模拟、能力停用在后续阶段。
 */
export * from "./html.ts";
export * from "./csv.ts";
export * from "./tokens.ts";
export * from "./filter.ts";
export * from "./store.ts";
export * from "./pages.ts";
export * from "./server.ts";
export * from "./config.ts";
export * from "./policy-file.ts";
export * from "./policy-admin.ts";
export * from "./policy-model.ts";
export * from "./drafts.ts";
export * from "./consumers.ts";
export * from "./admin.ts";
export * from "./admin-pages.ts";

export const PACKAGE_ID = "@portico/console" as const;
