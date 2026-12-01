/**
 * 第 9 轮遗留项：事务与迁移里 ROLLBACK 失败的路径。
 *
 * 真实数据库很难让 ROLLBACK 失败，这里用假连接模拟（不需要数据库）：
 *   - 原始错误不能被 ROLLBACK（或解锁）的错误顶掉；
 *   - StorePool.transaction：ROLLBACK 失败的连接要用 release(error) 交给 pg-pool 销毁；
 *     ROLLBACK 成功时照常归还（release 不带参数）。
 */
import pg from "pg";
import type { PoolClient } from "pg";

import { afterEach, describe, expect, it, vi } from "vitest";

import { StorePool, migrate } from "../src/index.ts";

interface FakeClient {
  readonly statements: string[];
  readonly releases: unknown[];
  readonly client: PoolClient;
}

/** 按语句前缀决定哪些失败。 */
function fakeClient(failOn: readonly string[]): FakeClient {
  const statements: string[] = [];
  const releases: unknown[] = [];
  const query = (text: unknown): Promise<{ rows: unknown[] }> => {
    const sql = typeof text === "string" ? text.trim() : "";
    statements.push(sql);
    const failing = failOn.find((prefix) => sql.startsWith(prefix));
    return failing === undefined
      ? Promise.resolve({ rows: [] })
      : Promise.reject(new Error(`模拟失败：${failing}`));
  };
  const client = {
    query,
    release: (error?: unknown): void => {
      releases.push(error);
    },
  } as unknown as PoolClient;
  return { statements, releases, client };
}

afterEach(() => {
  vi.restoreAllMocks();
});

function poolWith(fake: FakeClient): StorePool {
  vi.spyOn(pg.Pool.prototype, "connect").mockImplementation(() => Promise.resolve(fake.client) as never);
  // 构造不连库；连接串只需格式合法
  return new StorePool({ connectionString: "postgresql://portico@127.0.0.1:1/portico" });
}

describe("StorePool.transaction：ROLLBACK 失败", () => {
  it("抛出的是业务原始错误，连接被销毁（release 带错误）", async () => {
    const fake = fakeClient(["ROLLBACK"]);
    const pool = poolWith(fake);

    const original = new Error("业务失败");
    await expect(
      pool.transaction(() => Promise.reject(original)),
    ).rejects.toBe(original);

    expect(fake.statements).toContain("BEGIN");
    expect(fake.statements).toContain("ROLLBACK");
    expect(fake.releases).toHaveLength(1);
    expect(fake.releases[0]).toBeInstanceOf(Error);
    expect((fake.releases[0] as Error).message).toContain("ROLLBACK");
    await pool.close();
  });

  it("反向探针：ROLLBACK 成功时连接正常归还（release 不带参数）", async () => {
    const fake = fakeClient([]);
    const pool = poolWith(fake);

    await expect(pool.transaction(() => Promise.reject(new Error("业务失败")))).rejects.toThrow("业务失败");

    expect(fake.releases).toEqual([undefined]);
    await pool.close();
  });

  it("成功路径：COMMIT，连接正常归还", async () => {
    const fake = fakeClient([]);
    const pool = poolWith(fake);

    await expect(pool.transaction(() => Promise.resolve(42))).resolves.toBe(42);

    expect(fake.statements).toContain("COMMIT");
    expect(fake.releases).toEqual([undefined]);
    await pool.close();
  });
});

describe("migrate：ROLLBACK 与解锁失败", () => {
  it("迁移语句失败 + ROLLBACK 失败 + 解锁失败：抛出的仍是迁移语句的错误", async () => {
    // 第一个迁移文件以注释或 CREATE 开头；让 BEGIN 之后的第一条（迁移正文）失败
    const statements: string[] = [];
    let afterBegin = false;
    const client = {
      query: (text: unknown): Promise<{ rows: unknown[] }> => {
        const sql = typeof text === "string" ? text.trim() : "";
        statements.push(sql);
        if (sql === "BEGIN") {
          afterBegin = true;
          return Promise.resolve({ rows: [] });
        }
        if (afterBegin && sql !== "ROLLBACK" && !sql.startsWith("SELECT pg_advisory_unlock")) {
          afterBegin = false;
          return Promise.reject(new Error("迁移正文失败"));
        }
        if (sql === "ROLLBACK" || sql.startsWith("SELECT pg_advisory_unlock")) {
          return Promise.reject(new Error(`连接已断开：${sql}`));
        }
        return Promise.resolve({ rows: [] });
      },
    } as unknown as PoolClient;

    await expect(migrate(client, { schema: "portico_fake" })).rejects.toThrow("迁移正文失败");
    expect(statements).toContain("ROLLBACK");
    expect(statements.some((sql) => sql.startsWith("SELECT pg_advisory_unlock"))).toBe(true);
  });

  it("反向探针：迁移本身成功但解锁失败，要如实报错", async () => {
    const fake = fakeClient(["SELECT pg_advisory_unlock"]);
    await expect(migrate(fake.client, { schema: "portico_fake" })).rejects.toThrow("pg_advisory_unlock");
    expect(fake.statements.filter((sql) => sql === "COMMIT").length).toBeGreaterThan(0);
  });
});
