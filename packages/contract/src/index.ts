/**
 * @portico/contract —— 能力契约的加载与校验。
 *
 * errors 也放在本包：contract 依赖 InvalidContract 与 ValidationError，
 * 而 contract 是最底层的包。@portico/runtime 之后会重新导出这些错误类型。
 * 这一点偏离了迁移计划 §5 原定的 `runtime/src/errors.ts`。
 */
export * from "./errors.ts";
export * from "./contract.ts";

export const PACKAGE_ID = "@portico/contract" as const;
