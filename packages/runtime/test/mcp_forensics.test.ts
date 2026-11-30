/**
 * 归属头取证的单元测试。
 *
 * 这一层只在 M1 取证时用到（确认 Obot 注入了哪些头），但它读的是**原始请求头**，
 * 最容易顺手把密钥写进日志。断言集中在一件事上：密钥的值绝不出现。
 */
import { describe, expect, it } from "vitest";

import { formatAttributionProbe, probeAttribution } from "../src/mcp/forensics.ts";

const SECRET = "forensics-secret-1234567";

function raw(pairs: readonly (readonly [string, string])[]): string[] {
  return pairs.flatMap(([name, value]) => [name, value]);
}

describe("probeAttribution", () => {
  it("只保留 x-obot-* 头，键名小写", () => {
    const probe = probeAttribution(
      raw([
        ["X-Obot-User-Id", "U-1001"],
        ["x-obot-idp-groups", "portico-sales-south"],
        ["Content-Type", "application/json"],
        ["X-Portico-Gateway-Secret", SECRET],
      ]),
      SECRET,
      "POST",
      "/mcp",
    );

    expect(probe.headers).toEqual({
      "x-obot-user-id": "U-1001",
      "x-obot-idp-groups": "portico-sales-south",
    });
    expect(probe.method).toBe("POST");
    expect(probe.path).toBe("/mcp");
  });

  it("网关密钥只记三态，不记值", () => {
    const cases: [string, string][] = [
      ["absent", ""],
      ["ok", SECRET],
      ["wrong", "not-the-secret"],
    ];

    for (const [expected, presented] of cases) {
      const probe = probeAttribution(
        presented === "" ? [] : raw([["X-Portico-Gateway-Secret", presented]]),
        SECRET,
        "POST",
        "/mcp",
      );
      expect(probe.gateway_secret, presented).toBe(expected);
    }
  });

  it("重复的同名头标出数量（D-30 会拒绝它，取证时要看得见）", () => {
    const probe = probeAttribution(
      raw([
        ["X-Obot-User-Id", "U-1001"],
        ["x-obot-user-id", "U-1002"],
      ]),
      SECRET,
      "POST",
      "/mcp",
    );

    expect(probe.headers["x-obot-user-id"]).toBe("U-1001");
    expect(probe.headers["x-obot-user-id__count"]).toBe("2");
  });
});

describe("formatAttributionProbe", () => {
  it("输出一行，带 ATTRIBUTION 前缀与固定字段", () => {
    const line = formatAttributionProbe(
      probeAttribution(
        raw([
          ["X-Obot-User-Id", "U-1001"],
          ["X-Portico-Gateway-Secret", SECRET],
        ]),
        SECRET,
        "POST",
        "/mcp",
      ),
      "12:00:00",
    );

    expect(line.startsWith("ATTRIBUTION ")).toBe(true);
    const payload = JSON.parse(line.slice("ATTRIBUTION ".length)) as Record<string, unknown>;
    expect(payload["x-obot-user-id"]).toBe("U-1001");
    expect(payload["_gateway_secret"]).toBe("ok");
    expect(payload["_method"]).toBe("POST");
    expect(payload["_path"]).toBe("/mcp");
    expect(payload["_ts"]).toBe("12:00:00");
  });

  it("密钥的值不会出现在输出里", () => {
    for (const presented of [SECRET, "wrong-secret-value"]) {
      const line = formatAttributionProbe(
        probeAttribution(
          raw([
            ["x-obot-user-id", "U-1001"],
            ["x-portico-gateway-secret", presented],
          ]),
          SECRET,
          "POST",
          "/mcp",
        ),
        "12:00:00",
      );

      expect(line).not.toContain(SECRET);
      expect(line).not.toContain("wrong-secret-value");
    }
  });
});
