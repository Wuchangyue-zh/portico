/**
 * 审计查询的筛选条件：从 URL 查询串解析，**先校验再拼 SQL**。
 *
 * 所有值都走参数化查询，这里的校验不是为了防注入，而是为了：
 *   - 不合规的输入给出明确提示，而不是静默返回空结果；
 *   - 游标只接受本服务自己产出的格式。
 *
 * 日期按北京时间理解（中国没有夏令时，固定 +08:00）：`from=2026-12-01` 表示
 * 2026-12-01 00:00 北京时间起，`to=2026-12-01` 表示到当天结束（不含次日 00:00）。
 */

export const AUDIT_DECISIONS = ["allow", "deny"] as const;
export const AUDIT_RESULTS = ["pending", "succeeded", "failed", "rejected"] as const;

export interface AuditFilter {
  readonly from?: string;
  readonly to?: string;
  readonly actor?: string;
  readonly capability?: string;
  readonly decision?: (typeof AUDIT_DECISIONS)[number];
  readonly result?: (typeof AUDIT_RESULTS)[number];
  readonly reasonCode?: string;
  readonly trace?: string;
}

export interface AuditCursor {
  /** `occurred_at::text`：保留微秒，按原样回传给数据库比较。 */
  readonly occurredAt: string;
  readonly eventId: string;
}

export type ParsedAuditQuery =
  | { readonly ok: true; readonly filter: AuditFilter; readonly cursor: AuditCursor | null }
  | { readonly ok: false; readonly errors: readonly string[]; readonly filter: AuditFilter };

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const IDENT = /^[A-Za-z0-9._@:-]{1,128}$/;
const REASON_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const TRACE = /^[A-Za-z0-9._:-]{1,128}$/;
const CURSOR_TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?[+-]\d{2}(:\d{2})?$/;
const EVENT_ID = /^[A-Za-z0-9_-]{1,128}$/;

function isRealDate(text: string): boolean {
  if (!DATE.test(text)) {
    return false;
  }
  const date = new Date(`${text}T00:00:00+08:00`);
  return !Number.isNaN(date.getTime()) && shanghaiDate(date) === text;
}

/** Date → 北京时间的 YYYY-MM-DD。 */
export function shanghaiDate(date: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

/** 北京时间的显示格式：2026-12-02 08:40:12。 */
export function shanghaiDateTime(date: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (type: string): string => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}:${get("second")}`;
}

/** `from` 当天 00:00（北京时间）。 */
export function startOfDay(date: string): Date {
  return new Date(`${date}T00:00:00+08:00`);
}

/** `to` 次日 00:00（北京时间），作为不含的上界。 */
export function endOfDay(date: string): Date {
  return new Date(startOfDay(date).getTime() + 86_400_000);
}

export function encodeCursor(cursor: AuditCursor): string {
  return Buffer.from(JSON.stringify([cursor.occurredAt, cursor.eventId]), "utf8").toString("base64url");
}

export function decodeCursor(text: string): AuditCursor | null {
  if (text.length > 512 || !/^[A-Za-z0-9_-]+$/.test(text)) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== 2) {
    return null;
  }
  const [occurredAt, eventId] = parsed as unknown[];
  if (typeof occurredAt !== "string" || !CURSOR_TIME.test(occurredAt)) {
    return null;
  }
  if (typeof eventId !== "string" || !EVENT_ID.test(eventId)) {
    return null;
  }
  return { occurredAt, eventId };
}

function single(params: URLSearchParams, name: string, errors: string[]): string | undefined {
  const values = params.getAll(name);
  if (values.length > 1) {
    errors.push(`参数 ${name} 重复`);
    return undefined;
  }
  const value = values[0]?.trim() ?? "";
  return value === "" ? undefined : value;
}

/** 解析筛选条件。出错时仍返回已解析的部分，便于回填表单。 */
export function parseAuditQuery(params: URLSearchParams): ParsedAuditQuery {
  const errors: string[] = [];
  const filter: Record<string, string> = {};

  const from = single(params, "from", errors);
  if (from !== undefined) {
    if (isRealDate(from)) {
      filter["from"] = from;
    } else {
      errors.push("开始日期格式应为 YYYY-MM-DD");
    }
  }
  const to = single(params, "to", errors);
  if (to !== undefined) {
    if (isRealDate(to)) {
      filter["to"] = to;
    } else {
      errors.push("结束日期格式应为 YYYY-MM-DD");
    }
  }
  if (filter["from"] !== undefined && filter["to"] !== undefined && filter["from"] > filter["to"]) {
    errors.push("开始日期晚于结束日期");
  }

  const checks: [string, string, RegExp, string][] = [
    ["actor", "actor", IDENT, "员工标识只能包含字母、数字与 . _ @ : -，最长 128 位"],
    ["capability", "capability", IDENT, "能力 ID 只能包含字母、数字与 . _ @ : -，最长 128 位"],
    ["reason", "reasonCode", REASON_CODE, "原因码应为大写字母、数字与下划线，如 FORBIDDEN"],
    ["trace", "trace", TRACE, "trace_id 只能包含字母、数字与 . _ : -，最长 128 位"],
  ];
  for (const [param, key, pattern, message] of checks) {
    const value = single(params, param, errors);
    if (value !== undefined) {
      if (pattern.test(value)) {
        filter[key] = value;
      } else {
        errors.push(message);
      }
    }
  }

  const decision = single(params, "decision", errors);
  if (decision !== undefined) {
    if ((AUDIT_DECISIONS as readonly string[]).includes(decision)) {
      filter["decision"] = decision;
    } else {
      errors.push("决定只能是 allow 或 deny");
    }
  }
  const result = single(params, "result", errors);
  if (result !== undefined) {
    if ((AUDIT_RESULTS as readonly string[]).includes(result)) {
      filter["result"] = result;
    } else {
      errors.push("结果只能是 pending / succeeded / failed / rejected");
    }
  }

  let cursor: AuditCursor | null = null;
  const after = single(params, "after", errors);
  if (after !== undefined) {
    cursor = decodeCursor(after);
    if (cursor === null) {
      errors.push("翻页参数无效，请从第一页重新查询");
    }
  }

  const typed = filter as AuditFilter;
  return errors.length > 0 ? { ok: false, errors, filter: typed } : { ok: true, filter: typed, cursor };
}

/** 筛选条件 → 查询串（翻页、导出链接用）。 */
export function filterToParams(filter: AuditFilter): URLSearchParams {
  const params = new URLSearchParams();
  const pairs: [string, string | undefined][] = [
    ["from", filter.from],
    ["to", filter.to],
    ["actor", filter.actor],
    ["capability", filter.capability],
    ["decision", filter.decision],
    ["result", filter.result],
    ["reason", filter.reasonCode],
    ["trace", filter.trace],
  ];
  for (const [name, value] of pairs) {
    if (value !== undefined) {
      params.set(name, value);
    }
  }
  return params;
}
