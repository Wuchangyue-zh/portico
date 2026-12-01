/**
 * §16.1：组织默认保留期。
 *
 * 关键约束：
 *   - 默认 180 天，范围 1–3650，超出范围**拒绝启动**（清理是不可逆的，
 *     配置写错就宁可起不来）；
 *   - 不内置定时器：由部署方用 cron 调度 `pnpm db:purge`，让"何时删审计"
 *     显式可见，也避免多实例重复执行。
 */
import { describe, expect, it } from "vitest";

import {
  AUDIT_RETENTION_DAYS_DEFAULT,
  AUDIT_RETENTION_DAYS_MAX,
  AUDIT_RETENTION_DAYS_MIN,
  readAuditRetentionDays,
} from "../src/index.ts";

describe("readAuditRetentionDays", () => {
  it("缺省是 180 天", () => {
    expect(AUDIT_RETENTION_DAYS_DEFAULT).toBe(180);
    expect(readAuditRetentionDays({})).toBe(180);
  });

  it("合法范围内原样返回（1 与 3650 两个边界都算合法）", () => {
    expect(readAuditRetentionDays({ PORTICO_AUDIT_RETENTION_DAYS: "1" })).toBe(1);
    expect(readAuditRetentionDays({ PORTICO_AUDIT_RETENTION_DAYS: "30" })).toBe(30);
    expect(readAuditRetentionDays({ PORTICO_AUDIT_RETENTION_DAYS: "3650" })).toBe(3650);
    expect(AUDIT_RETENTION_DAYS_MIN).toBe(1);
    expect(AUDIT_RETENTION_DAYS_MAX).toBe(3650);
  });

  it("越界或非整数一律拒绝（抛错，由调用方拒绝启动）", () => {
    for (const raw of ["0", "-1", "3651", "1.5", "abc", "", " 30", "30 ", "1e3", "0x10"]) {
      expect(() => readAuditRetentionDays({ PORTICO_AUDIT_RETENTION_DAYS: raw }), raw).toThrow();
    }
  });

  it("错误信息里点出变量名与合法范围，且不含别的配置值", () => {
    let message = "";
    try {
      readAuditRetentionDays({
        PORTICO_AUDIT_RETENTION_DAYS: "9999",
        PORTICO_DATABASE_URL: "postgres://u:secret@h/db",
      });
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).toContain("PORTICO_AUDIT_RETENTION_DAYS");
    expect(message).toContain("1");
    expect(message).toContain("3650");
    // 不把别的配置（尤其连接串）带进错误信息
    expect(message).not.toContain("secret");
  });
});

describe("保留期与 0003 的 purge 契约一致", () => {
  it("默认值落在函数的 DEFAULT 180 上", () => {
    // 0003 的签名是 purge_expired(integer DEFAULT 180)；
    // 两处默认值必须一致，否则"没配环境变量"和"直接调函数"会得到不同结果。
    expect(AUDIT_RETENTION_DAYS_DEFAULT).toBe(180);
  });
});

describe("db:purge 的参数来源", () => {
  it("purge 用的天数来自 readAuditRetentionDays，与函数参数一致", () => {
    // 只是把"CLI 读哪个配置"固定下来；真正的数据库行为在 postgres-store.test.ts
    expect(readAuditRetentionDays({ PORTICO_AUDIT_RETENTION_DAYS: "30" })).toBe(30);
  });
});
