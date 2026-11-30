/**
 * 连接参数与口令脱敏（§14 第 6、7 条）。
 *
 * 两件事：
 *   1. 连接池必须有 `connectionTimeoutMillis` 与 `query_timeout`。没有前者时
 *      "数据库主机不可达"会让请求无限挂起（pg-pool 默认 0 = 无限等），
 *      `statement_timeout` 并不覆盖建连阶段。
 *   2. pg 抛出的错误在向上抛或写日志之前必须去掉口令。`pg-connection-string`
 *      自己会把 `err.input` 脱敏成 `*****REDACTED*****`，但**裸 `new URL()`
 *      不会**——它把完整连接串放进 `err.input`，`util.inspect` 与
 *      `JSON.stringify` 都会把它带出来。所以自己解析 DSN 时必须先包好。
 */
import { describe, expect, it } from "vitest";

import {
  DEFAULT_CONNECTION_TIMEOUT_MS,
  DEFAULT_STATEMENT_TIMEOUT_MS,
  StorePool,
  redactConnectionError,
  resolveConnectionString,
} from "../src/index.ts";

const DSN = "postgresql://user:pass@127.0.0.1:5432/portico";

describe("§14-6 连接池参数", () => {
  it("默认带上 connectionTimeoutMillis 与 query_timeout，且与 statement_timeout 一致", () => {
    const pool = new StorePool({ connectionString: DSN });
    const options = pool.poolOptions;

    expect(options.connectionTimeoutMillis).toBe(DEFAULT_CONNECTION_TIMEOUT_MS);
    expect(options.connectionTimeoutMillis).toBe(5_000);
    expect(options.statement_timeout).toBe(DEFAULT_STATEMENT_TIMEOUT_MS);
    expect(options.query_timeout).toBe(DEFAULT_STATEMENT_TIMEOUT_MS);

    return pool.close();
  });

  it("显式传入的 statementTimeoutMs 同时作用于 statement_timeout 与 query_timeout", () => {
    const pool = new StorePool({ connectionString: DSN, statementTimeoutMs: 1_234 });
    const options = pool.poolOptions;

    expect(options.statement_timeout).toBe(1_234);
    expect(options.query_timeout).toBe(1_234);

    return pool.close();
  });

  it("search_path 由 SET 设置，不拼进连接串", () => {
    // 设计 §12 第 8 条：schema 不进 DSN。这里只需要确认构造时连接串原样保留。
    const pool = new StorePool({ connectionString: DSN, schema: "portico_test_x" });

    expect(pool.schema).toBe("portico_test_x");
    expect(pool.poolOptions.connectionString).toBe(DSN);

    return pool.close();
  });
});

describe("§14-7 口令脱敏", () => {
  it("合法的连接串能通过校验", () => {
    expect(() => {
      resolveConnectionString(DSN);
    }).not.toThrow();
  });

  it("非法连接串：抛出的错误里没有口令", () => {
    // 这类串会让 new URL() 抛 ERR_INVALID_URL，而它的 `input` 属性里是完整原文
    const bad = "postgres://u:S3cretXYZ@h:notaport/db";

    let caught: unknown;
    try {
      resolveConnectionString(bad);
      throw new Error("本应抛错");
    } catch (error) {
      caught = error;
    }

    const text = [
      (caught as Error).message,
      (caught as Error).stack ?? "",
      JSON.stringify(caught),
      String(caught),
    ].join("\n");

    expect(text).not.toContain("S3cretXYZ");
    expect(text).toContain("连接串");
  });

  it("报告里那条 DSN（主机是 %zz）无论哪一层报错，口令都不出现", () => {
    // 这一条的 new URL() 是能解析的（主机名是 "%zz"），真正的失败发生在建连阶段。
    const bad = "postgres://u:S3cretXYZ@%zz/db";

    let caught: unknown;
    try {
      resolveConnectionString(bad);
    } catch (error) {
      caught = error;
    }
    if (caught instanceof Error) {
      expect(`${caught.name}: ${caught.message}`).not.toContain("S3cretXYZ");
      // 序列化整个错误（含自定义属性）也不该带出口令
      expect(JSON.stringify(caught)).not.toContain("S3cretXYZ");
    }

    // 交给 redactConnectionError 之后同样干净
    const simulated = Object.assign(new Error("getaddrinfo ENOTFOUND %zz"), { input: bad });
    const redacted = redactConnectionError(simulated, bad);
    expect(redacted.message).not.toContain("S3cretXYZ");
    expect(JSON.stringify(redacted)).not.toContain("S3cretXYZ");
  });

  it("redactConnectionError：message / stack / inspect 里都不含口令", () => {
    // 模拟 pg 抛出的错误：它的 message 里带主机与用户名，但（据实测）不带口令；
    // 真正的风险是 err.input 里那一整串原文。
    const error = Object.assign(new Error("getaddrinfo ENOTFOUND %zz"), {
      input: "postgres://u:S3cretXYZ@%zz/db",
      connectionString: "postgres://u:S3cretXYZ@%zz/db",
    });

    const redacted = redactConnectionError(error, "postgres://u:S3cretXYZ@%zz/db");
    const text = [redacted.message, redacted.stack ?? "", JSON.stringify(redacted)].join("\n");

    expect(text).not.toContain("S3cretXYZ");
    // 仍然保留"发生了什么"，否则排障没有线索
    expect(redacted.message).toContain("ENOTFOUND");
  });

  it("redactConnectionError 也处理非 Error 值", () => {
    const redacted = redactConnectionError("boom postgres://u:S3cretXYZ@h/db", DSN);

    expect(redacted.message).not.toContain("S3cretXYZ");
    expect(redacted.message).toContain("boom");
  });

  it("口令里含特殊字符时同样能脱敏（转义过的 %40 与裸 @ 两种写法）", () => {
    const cases = [
      "postgres://u:p%40ss%3Aword@host:5432/db",
      "postgres://u:p@ss:word@host:5432/db",
    ];

    for (const dsn of cases) {
      const redacted = redactConnectionError(new Error(`连接失败：${dsn}`), dsn);
      expect(redacted.message, dsn).not.toContain("p@ss");
      expect(redacted.message, dsn).not.toContain("p%40ss");
    }
  });
});
