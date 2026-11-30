/**
 * @portico/mock-legacy —— mock ERP / CRM 适配器。
 *
 * 对应 poc-python-final:poc/src/portico_poc/adapters/mock_erp.py、mock_crm.py。
 * 第 3 步已完整移植（含翻页游标实现），翻页的 12 项测试在第 4 步移植。
 */
export * from "./canonical.ts";
export * from "./erp.ts";
export * from "./crm.ts";
export * from "./mcp-demo.ts";

export const PACKAGE_ID = "@portico/mock-legacy" as const;
