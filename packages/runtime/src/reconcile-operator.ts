/**
 * §17 M-7 / B-2：resolve 的入参校验与 reason_detail 格式。
 *
 * 这些是纯函数，内存实现与 PG 实现（以及 CLI）共用同一份规则，避免两边漂移。
 */
import { AUDIT_REASON_DETAIL_MAX_LENGTH } from "./audit-reason.ts";
import { ValidationError } from "./errors.ts";

/** M-7：note 的上限从 500 降到 400，给固定格式的其余字段留出预算。 */
export const RECONCILE_NOTE_MAX_LENGTH = 400;

/** M-7：`--by` 的上限。 */
export const RECONCILE_BY_MAX_LENGTH = 64;

/** M-7：`--by` 的字符集。只允许标识符常用的字符，避免把控制字符写进审计。 */
export const RECONCILE_BY_PATTERN = /^[A-Za-z0-9._@-]+$/;

/** M-7：`os_user` 截到 64 字符。 */
export const RECONCILE_OS_USER_MAX_LENGTH = 64;

export interface ReconcileOperator {
  /** 必填：谁做的核对。进审计的 actor_id 与 reason_detail。 */
  readonly by: string;
  /** 说明。进 reason_detail 的 note= 段。 */
  readonly note: string;
  /**
   * 执行 CLI 的操作系统用户（M-7①）。
   *
   * 与 `--by` 分开：`--by` 是"业务上认可的人"，os_user 是"实际动了这台机器的人"。
   * 两者都要留痕——运维代操作时，这两个值会不同。
   */
  readonly osUser: string;
}

/** 校验并规范化 `--by`。 */
export function validateOperatorId(raw: string): string {
  const by = raw.trim();
  if (by === "") {
    throw new ValidationError("resolve 需要 --by <操作人>：审计里要记下是谁做的核对");
  }
  if (by.length > RECONCILE_BY_MAX_LENGTH) {
    throw new ValidationError(
      `resolve 的 --by 最长为 ${String(RECONCILE_BY_MAX_LENGTH)} 字符，当前 ${String(by.length)}`,
    );
  }
  if (!RECONCILE_BY_PATTERN.test(by)) {
    throw new ValidationError(
      "resolve 的 --by 只允许字母、数字与 . _ @ -（避免把控制字符写进审计）",
    );
  }
  return by;
}

/** 校验并规范化 `--note`。 */
export function validateNote(raw: string): string {
  const note = raw.trim();
  if (note === "") {
    throw new ValidationError("resolve 需要 --note <说明>：人工结论必须留下依据");
  }
  if (note.length > RECONCILE_NOTE_MAX_LENGTH) {
    throw new ValidationError(
      `resolve 的 --note 最长为 ${String(RECONCILE_NOTE_MAX_LENGTH)} 字符，当前 ${String(note.length)}`,
    );
  }
  return note;
}

/** 规范化 os_user：缺失或空白时用 `unknown`，并截到 64 字符。 */
export function normalizeOsUser(raw: string | undefined): string {
  const value = (raw ?? "").trim();
  const fallback = value === "" ? "unknown" : value;
  return fallback.length <= RECONCILE_OS_USER_MAX_LENGTH
    ? fallback
    : fallback.slice(0, RECONCILE_OS_USER_MAX_LENGTH);
}

/**
 * 拼 `reason_detail`（M-7②）。
 *
 * 固定格式：`by=<by>; os_user=<os_user>; note=<note>`。
 *
 * **不做拼接后截断**——那会把 note 尾部连同 os_user 一起截掉，审计就失去意义了。
 * 改为：拼出来的长度超过 500 时直接报错，让操作人把 note 写短一点。
 * 按 note ≤400、by ≤64、os_user ≤64 的输入规则，最坏情况是 548 字符，
 * 所以这条拒绝是可达的，必须显式处理。
 */
export function buildReasonDetail(operator: ReconcileOperator): string {
  const detail = `by=${operator.by}; os_user=${operator.osUser}; note=${operator.note}`;
  if (detail.length > AUDIT_REASON_DETAIL_MAX_LENGTH) {
    throw new ValidationError(
      `reason_detail 拼出来 ${String(detail.length)} 字符，超过上限 ${String(AUDIT_REASON_DETAIL_MAX_LENGTH)}；` +
        "请把 --note 写短一些（不会自动截断，否则会把 by/os_user 一起截掉）",
    );
  }
  return detail;
}

/** 一步到位：校验全部入参并返回规范化后的 operator 与 detail。 */
export function prepareOperator(input: {
  readonly by: string;
  readonly note: string;
  readonly osUser: string | undefined;
}): { readonly operator: ReconcileOperator; readonly reasonDetail: string } {
  const operator: ReconcileOperator = {
    by: validateOperatorId(input.by),
    note: validateNote(input.note),
    osUser: normalizeOsUser(input.osUser),
  };
  return { operator, reasonDetail: buildReasonDetail(operator) };
}
