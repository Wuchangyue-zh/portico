/**
 * §16.1：审计保留期的配置与清理入口。
 *
 * 为什么不内置定时器：清理是**不可逆**的，什么时候删审计必须是显式的运维动作。
 * 内置定时器会在多实例部署时被每个副本各跑一遍，也会让"谁在什么时候删了审计"
 * 变得不可追溯。所以只提供 `pnpm db:purge`，由 cron / systemd timer 调度。
 */

/** 组织默认保留期：180 天（§16.1）。与 0003 里 `purge_expired(integer DEFAULT 180)` 一致。 */
export const AUDIT_RETENTION_DAYS_DEFAULT = 180;

/** 允许的最小保留期：1 天。小于这个值基本等于"随时可能删"。 */
export const AUDIT_RETENTION_DAYS_MIN = 1;

/** 允许的最大保留期：10 年。再长就应该明确写进契约的 retention_days。 */
export const AUDIT_RETENTION_DAYS_MAX = 3650;

const DECIMAL_INTEGER = /^\d+$/;

/**
 * 读取 `PORTICO_AUDIT_RETENTION_DAYS`。
 *
 * 越界、非整数、空串一律抛错——由调用方转成"拒绝启动"。清理是不可逆的，
 * 配置写错时宁可起不来，也不要删掉不该删的审计。
 */
export function readAuditRetentionDays(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env["PORTICO_AUDIT_RETENTION_DAYS"];
  if (raw === undefined) {
    return AUDIT_RETENTION_DAYS_DEFAULT;
  }
  if (!DECIMAL_INTEGER.test(raw)) {
    throw new Error(
      `PORTICO_AUDIT_RETENTION_DAYS 必须是十进制整数（${String(AUDIT_RETENTION_DAYS_MIN)}–${String(AUDIT_RETENTION_DAYS_MAX)}），` +
        `当前值无法解析。`,
    );
  }
  const days = Number(raw);
  if (days < AUDIT_RETENTION_DAYS_MIN || days > AUDIT_RETENTION_DAYS_MAX) {
    throw new Error(
      `PORTICO_AUDIT_RETENTION_DAYS 超出范围：允许 ${String(AUDIT_RETENTION_DAYS_MIN)}–${String(AUDIT_RETENTION_DAYS_MAX)} 天，` +
        `收到 ${String(days)}。审计删早了无法补回，因此这里直接拒绝启动。`,
    );
  }
  return days;
}
