import { describe, expect, it } from "vitest";

import {
  ConsoleConfigError,
  csvField,
  csvRow,
  decodeCursor,
  encodeCursor,
  endOfDay,
  escapeHtml,
  filterToParams,
  hashToken,
  html,
  isWellFormedToken,
  newToken,
  parseAuditQuery,
  parseConsoleConfig,
  shanghaiDateTime,
  startOfDay,
} from "../src/index.ts";

const XSS = [`<script>alert(1)</script>`, `"><img src=x onerror=alert(1)>`, `' onmouseover='x`, "`${1}`", "&amp;"];

describe("html：插值一律转义", () => {
  it("字符串插值转义 & < > \" ' `", () => {
    for (const payload of XSS) {
      const out = html`<td title="${payload}">${payload}</td>`.toString();
      expect(out).not.toContain("<script>");
      expect(out).not.toContain("<img");
      expect(out).not.toMatch(/title="[^"]*"[^>]/);
    }
    expect(escapeHtml(`<a href="x">'&\``)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#96;");
  });

  it("嵌套的 html 片段原样拼接，数组逐项拼接，null/undefined/false 输出空", () => {
    const inner = html`<b>${"<i>"}</b>`;
    expect(html`<p>${inner}${["a", html`<br>`]}${null}${undefined}${false}${0}</p>`.toString()).toBe(
      "<p><b>&lt;i&gt;</b>a<br>0</p>",
    );
  });
});

describe("csv：RFC 4180 与公式注入", () => {
  it("逗号、引号、换行要加引号", () => {
    expect(csvField('a,"b"\nc')).toBe('"a,""b""\nc"');
    expect(csvField("plain")).toBe("plain");
    expect(csvField(null)).toBe("");
    expect(csvRow(["a", 1, null])).toBe("a,1,\r\n");
  });

  it("以 = + - @ 制表符 回车开头的文本前加单引号；数字不受影响", () => {
    for (const payload of ["=HYPERLINK(\"x\")", "+1+1", "-2", "@SUM(A1)", "\tx", "\rx"]) {
      expect(csvField(payload).replace(/^"/, "").startsWith("'")).toBe(true);
    }
    expect(csvField(-5)).toBe("-5");
  });
});

describe("令牌", () => {
  it("256 位随机、base64url 43 位；哈希是 64 位十六进制", () => {
    const a = newToken();
    expect(isWellFormedToken(a)).toBe(true);
    expect(a).not.toBe(newToken());
    expect(hashToken(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(isWellFormedToken(`${a}x`)).toBe(false);
    expect(isWellFormedToken("short")).toBe(false);
  });
});

describe("审计筛选条件", () => {
  it("合法条件全部解析", () => {
    const parsed = parseAuditQuery(
      new URLSearchParams({
        from: "2026-11-01",
        to: "2026-11-30",
        actor: "U-1001",
        capability: "erp.order.search",
        decision: "deny",
        result: "rejected",
        reason: "FORBIDDEN",
        trace: "trc_abc",
      }),
    );
    expect(parsed).toEqual({
      ok: true,
      cursor: null,
      filter: {
        from: "2026-11-01",
        to: "2026-11-30",
        actor: "U-1001",
        capability: "erp.order.search",
        decision: "deny",
        result: "rejected",
        reasonCode: "FORBIDDEN",
        trace: "trc_abc",
      },
    });
  });

  it("不合规的值给出提示，不静默忽略", () => {
    const cases: Record<string, string> = {
      from: "2026-02-30",
      to: "2026/11/30",
      actor: "U 1001",
      decision: "maybe",
      result: "ok",
      reason: "forbidden",
      trace: "<x>",
      after: "!!!",
    };
    for (const [name, value] of Object.entries(cases)) {
      const parsed = parseAuditQuery(new URLSearchParams({ [name]: value }));
      expect(parsed.ok, name).toBe(false);
    }
    expect(parseAuditQuery(new URLSearchParams("actor=a&actor=b")).ok).toBe(false);
    expect(parseAuditQuery(new URLSearchParams({ from: "2026-12-02", to: "2026-12-01" })).ok).toBe(false);
  });

  it("日期按北京时间：from 当天 00:00，to 次日 00:00（不含）", () => {
    expect(startOfDay("2026-12-02").toISOString()).toBe("2026-12-01T16:00:00.000Z");
    expect(endOfDay("2026-12-02").toISOString()).toBe("2026-12-02T16:00:00.000Z");
    expect(shanghaiDateTime(new Date("2026-12-01T16:00:00Z"))).toBe("2026-12-02 00:00:00");
  });

  it("游标往返；篡改过的游标拒绝", () => {
    const cursor = { occurredAt: "2026-12-02 08:40:12.123456+08", eventId: "evt_1a2b-3c" };
    expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor);
    const bad = Buffer.from(JSON.stringify(["2026-12-02'; DROP TABLE x;--", "evt"]), "utf8").toString("base64url");
    expect(decodeCursor(bad)).toBeNull();
    expect(decodeCursor(Buffer.from('{"a":1}', "utf8").toString("base64url"))).toBeNull();
  });

  it("filterToParams 与 parseAuditQuery 往返一致", () => {
    const filter = { from: "2026-11-01", actor: "U-1001", reasonCode: "FORBIDDEN" } as const;
    const parsed = parseAuditQuery(filterToParams(filter));
    expect(parsed.ok && parsed.filter).toEqual(filter);
  });
});

describe("parseConsoleConfig", () => {
  const base = { PORTICO_DATABASE_URL: "postgresql://u@127.0.0.1:5432/portico" };

  it("默认：127.0.0.1:8200，对外地址 http://localhost:8200，开发环境允许登录链接", () => {
    const config = parseConsoleConfig(base);
    expect(config).toMatchObject({
      host: "127.0.0.1",
      port: 8200,
      publicUrl: "http://localhost:8200",
      orgId: "org-demo",
      loginLinkEnabled: true,
      production: false,
    });
  });

  it("生产环境默认关闭登录链接，显式打开才行", () => {
    expect(parseConsoleConfig({ ...base, PORTICO_ENV: "production" }).loginLinkEnabled).toBe(false);
    expect(
      parseConsoleConfig({ ...base, PORTICO_ENV: "production", PORTICO_CONSOLE_ALLOW_LOGIN_LINK: "1" }).loginLinkEnabled,
    ).toBe(true);
  });

  it("对外地址：非本机必须 https，不能带路径", () => {
    expect(() => parseConsoleConfig({ ...base, PORTICO_CONSOLE_PUBLIC_URL: "http://10.0.0.5:8200" })).toThrow(
      ConsoleConfigError,
    );
    expect(() => parseConsoleConfig({ ...base, PORTICO_CONSOLE_PUBLIC_URL: "https://console.example.com/x" })).toThrow(
      ConsoleConfigError,
    );
    expect(parseConsoleConfig({ ...base, PORTICO_CONSOLE_PUBLIC_URL: "https://console.example.com" }).publicUrl).toBe(
      "https://console.example.com",
    );
  });

  it("缺数据库、端口不合法：报错且不回显值", () => {
    expect(() => parseConsoleConfig({})).toThrow(/PORTICO_DATABASE_URL/);
    expect(() => parseConsoleConfig({ ...base, PORTICO_CONSOLE_PORT: "80a" })).toThrow(/PORTICO_CONSOLE_PORT/);
    expect(() => parseConsoleConfig({ ...base, PORTICO_CONSOLE_PORT: "70000" })).toThrow(/PORTICO_CONSOLE_PORT/);
  });
});
