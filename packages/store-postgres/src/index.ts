/**
 * @portico/store-postgres —— 审计与幂等的 Postgres 实现，以及 SQL 迁移。
 *
 * 只做 Portico 自身的持久化（审计、幂等）。业务数据仍归旧系统（ADR-004）。
 */
export * from "./pool.ts";
export * from "./checksum.ts";
export * from "./migrate.ts";
export * from "./audit.ts";
export * from "./idempotency.ts";
export * from "./reconcile.ts";
export * from "./retention.ts";
export * from "./config.ts";
export * from "./policy.ts";

export const PACKAGE_ID = "@portico/store-postgres" as const;
