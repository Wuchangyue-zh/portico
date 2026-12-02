/**
 * CSV 导出（RFC 4180）与公式注入防护（设计 §7）。
 *
 * - 字段含逗号、双引号、CR、LF 时加双引号，内部双引号写两遍；
 * - 以 `= + - @`、制表符、回车开头的字段前面加一个单引号：Excel / WPS 打开时不会当成公式执行。
 *   审计里的 actor_id、reason_detail 都可能来自外部输入，不能假定它们干净；
 * - 行尾用 CRLF；文件开头加 UTF-8 BOM，否则 Excel 打开中文会乱码。
 */

const FORMULA_PREFIX = /^[=+\-@\t\r]/;

export function csvField(value: string | number | null | undefined): string {
  if (value === null || value === undefined) {
    return "";
  }
  let text = typeof value === "number" ? String(value) : value;
  if (typeof value === "string" && FORMULA_PREFIX.test(text)) {
    text = `'${text}`;
  }
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function csvRow(fields: readonly (string | number | null | undefined)[]): string {
  return `${fields.map(csvField).join(",")}\r\n`;
}

export const CSV_BOM = "\uFEFF";
