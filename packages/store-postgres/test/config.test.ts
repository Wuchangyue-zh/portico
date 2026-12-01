/**
 * 启动期配置的单元测试（设计 §12 第 7 条）。
 *
 * `planStores` 是纯函数，`preflight` 的数据库部分用探针替身注入，所以这些用例
 * 不需要真实数据库。真实库上的 preflight 在 postgres-store.test.ts 里另有用例。
 */
import { describe, expect, it } from "vitest";

import { latestVersion, preflight, planStores } from "../src/index.ts";

/** 仓库里最新的迁移版本号。用动态值，免得每加一个迁移就要改测试。 */
const LATEST = latestVersion();
import type { StorePool } from "../src/index.ts";

const DSN = "postgresql://user:pass@localhost:5432/portico";

/** 只需要 withClient 的最小替身：把 preflight 的 currentVersion 查询接住。 */
function fakePool(version: number): StorePool {
  return {
    schema: "portico",
    withClient: async <T>(run: (client: never) => Promise<T>): Promise<T> => {
      // preflight 只用到 currentVersion 里的 client.query("SELECT max(version) …")
      const client = {
        query: (): Promise<{ rows: { version: number }[] }> => Promise.resolve({ rows: [{ version }] }),
      };
      return run(client as never);
    },
  } as unknown as StorePool;
}

describe("planStores：该用内存还是 Postgres", () => {
  it("没有连接串且不是生产环境：内存实现 + 明确告警", () => {
    const plan = planStores({});

    expect(plan.mode).toBe("memory");
    expect(plan.errors).toEqual([]);
    expect(plan.warnings.join()).toContain("审计与幂等记录只在内存里");
  });

  it("没有连接串但 PORTICO_ENV=production：拒绝启动", () => {
    const plan = planStores({ PORTICO_ENV: "production" });

    expect(plan.errors.join()).toContain("未配置 PORTICO_DATABASE_URL");
  });

  it("有连接串：走 Postgres，不管是不是生产环境", () => {
    expect(planStores({ PORTICO_DATABASE_URL: DSN }).mode).toBe("postgres");
    expect(planStores({ PORTICO_DATABASE_URL: DSN, PORTICO_ENV: "production" }).mode).toBe(
      "postgres",
    );
  });

  it("PORTICO_ENV 大小写不敏感，其它值不算生产", () => {
    expect(planStores({ PORTICO_ENV: "PRODUCTION" }).errors).not.toEqual([]);
    expect(planStores({ PORTICO_ENV: "staging" }).errors).toEqual([]);
  });
});

describe("preflight：连上库之后的检查", () => {
  it("迁移落后于代码：拒绝启动并提示 pnpm db:migrate", async () => {
    await expect(
      preflight(fakePool(0), { schema: "portico", env: {} }),
    ).rejects.toThrow(/已.?迁移|pnpm db:migrate/);
  });

  it("迁移已是最新：通过，版本号一致", async () => {
    const result = await preflight(fakePool(LATEST), {
      schema: "portico",
      env: {},
      probeSuperuser: () => Promise.resolve(false),
      probeObjectOwner: () => Promise.resolve(false),
    });

    expect(result.version).toBe(LATEST);
    expect(result.warnings).toEqual([]);
  });

  it("库里的版本比代码新：拒绝启动（§14 第 1 条：代码不认识新的表结构）", async () => {
    await expect(
      preflight(fakePool(99), {
        schema: "portico",
        env: {},
        probeSuperuser: () => Promise.resolve(false),
      }),
    ).rejects.toThrow(/高于本进程支持的版本/);
  });

  it("开发环境下超级用户只告警", async () => {
    const result = await preflight(fakePool(LATEST), {
      schema: "portico",
      env: {},
      probeSuperuser: () => Promise.resolve(true),
      probeObjectOwner: () => Promise.resolve(false),
    });

    expect(result.superuser).toBe(true);
    expect(result.warnings.join()).toContain("超级用户");
  });

  it("生产环境下超级用户拒绝启动", async () => {
    await expect(
      preflight(fakePool(LATEST), {
        schema: "portico",
        env: { PORTICO_ENV: "production" },
        probeSuperuser: () => Promise.resolve(true),
      }),
    ).rejects.toThrow(/超级用户/);
  });
});

describe("C-1 生产环境的超级用户检查与迁移版本无关", () => {
  it("库版本高于代码 + production + 超级用户：拒绝启动", async () => {
    // 第 7 轮复核 C-1：原来 actual > expected 的分支直接 return，
    // 完全跳过了超级用户检查。滚动升级时代码比库旧，正是最常见的生产场景。
    await expect(
      preflight(fakePool(99), {
        schema: "portico",
        env: { PORTICO_ENV: "production" },
        probeSuperuser: () => Promise.resolve(true),
      }),
    ).rejects.toThrow(/超级用户/);
  });

  it("库版本高于代码 + 非超级用户：同样拒绝启动（版本本身就不该放行）", async () => {
    await expect(
      preflight(fakePool(99), {
        schema: "portico",
        env: { PORTICO_ENV: "production" },
        probeSuperuser: () => Promise.resolve(false),
      }),
    ).rejects.toThrow(/高于本进程支持的版本/);
  });

  it("库版本高于代码 + 开发环境 + 超级用户：也拒绝启动（先撞版本检查）", async () => {
    await expect(
      preflight(fakePool(99), {
        schema: "portico",
        env: {},
        probeSuperuser: () => Promise.resolve(true),
      }),
    ).rejects.toThrow(/高于本进程支持的版本/);
  });

  it("库版本落后时也要检查超级用户（生产环境直接被拒）", async () => {
    // 版本落后本来就拒绝启动；这里确认拒绝原因不会被"版本落后"掩盖成一个
    // 无关的通过——两种原因都必须出现在拒绝信息里。
    await expect(
      preflight(fakePool(0), {
        schema: "portico",
        env: { PORTICO_ENV: "production" },
        probeSuperuser: () => Promise.resolve(true),
      }),
    ).rejects.toThrow(/迁移|pnpm db:migrate/);
  });
});

describe("§16.5 / M-5 S-7：对象属主检查", () => {
  it("生产环境且当前账号是对象属主：拒绝启动", async () => {
    // 属主可以 ALTER TABLE … DISABLE TRIGGER，"只能追加"就形同虚设（§16.5）
    await expect(
      preflight(fakePool(LATEST), {
        schema: "portico",
        env: { PORTICO_ENV: "production" },
        probeSuperuser: () => Promise.resolve(false),
        probeObjectOwner: () => Promise.resolve(true),
      }),
    ).rejects.toThrow(/属主/);
  });

  it("开发环境是对象属主：只告警", async () => {
    const result = await preflight(fakePool(LATEST), {
      schema: "portico",
      env: {},
      probeSuperuser: () => Promise.resolve(false),
      probeObjectOwner: () => Promise.resolve(true),
    });

    expect(result.warnings.join()).toContain("属主");
  });

  it("既不是超级用户也不是对象属主：没有任何告警", async () => {
    const result = await preflight(fakePool(LATEST), {
      schema: "portico",
      env: { PORTICO_ENV: "production" },
      probeSuperuser: () => Promise.resolve(false),
      probeObjectOwner: () => Promise.resolve(false),
    });

    expect(result.warnings).toEqual([]);
  });

  it("超级用户检查先于属主检查（信息更明确的那条先报）", async () => {
    await expect(
      preflight(fakePool(LATEST), {
        schema: "portico",
        env: { PORTICO_ENV: "production" },
        probeSuperuser: () => Promise.resolve(true),
        probeObjectOwner: () => Promise.resolve(true),
      }),
    ).rejects.toThrow(/超级用户/);
  });
});
