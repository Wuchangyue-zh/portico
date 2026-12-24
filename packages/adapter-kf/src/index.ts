/**
 * @portico/adapter-kf —— 客服平台管理 API 的适配器（首个真实模块）。
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export * from "./protocol.ts";
export * from "./delegation.ts";
export * from "./hospital-search.ts";
export * from "./config.ts";

/** 本包自带的能力契约文件。 */
export const KF_CONTRACT_FILES: readonly string[] = [
  join(dirname(fileURLToPath(import.meta.url)), "..", "contracts", "kf.hospital.search.json"),
];

export const PACKAGE_ID = "@portico/adapter-kf" as const;
