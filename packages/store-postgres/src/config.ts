/**
 * 运行时配置：该用哪种存储、启动前要检查什么。
 *
 * 设计 §3 / §12 第 7 条：
 *   - 设置了 `PORTICO_DATABASE_URL` → 用 Postgres，**启动前检查迁移是否最新**，
 *     没到最新就拒绝启动（运行时**不**自动迁移）；
 *   - 没设置 → 内存实现，并明确打印"审计未持久化"；
 *   - `PORTICO_ENV=production` 且缺少连接串 → 拒绝启动；
 *   - `PORTICO_ENV=production` 且连接账号是超级用户 → 拒绝启动；开发环境只告警。
 *
 * 判断分成两步，是因为"该不该连库"不需要数据库，而"迁移是否最新 / 是不是超级用户"
 * 需要连上才知道。这样纯逻辑可以单独测，不依赖真实库。
 */
import type { AuditSink, IdempotencyStore } from "@portico/runtime";

import { PostgresAuditSink } from "./audit.ts";
import { PostgresIdempotencyStore } from "./idempotency.ts";
import { MigrationChecksumError, currentVersion, latestVersion, migrate } from "./migrate.ts";
import { StorePool, isObjectOwner, isSuperuser, poolMaxFromEnv, redactConnectionError } from "./pool.ts";

export type StoreEnv = Readonly<Record<string, string | undefined>>;

export type StoreMode = "memory" | "postgres";

export interface StorePlan {
  readonly mode: StoreMode;
  /** 启动时可以打印的提示，不阻断启动。 */
  readonly warnings: readonly string[];
  /** 非空表示配置有误，调用方应当拒绝启动（退出码 1）。 */
  readonly errors: readonly string[];
}

function isProduction(env: StoreEnv): boolean {
  return (env["PORTICO_ENV"] ?? "").toLowerCase() === "production";
}

/** 纯决策：只看环境变量，不碰数据库。 */
export function planStores(env: StoreEnv): StorePlan {
  const dsn = env["PORTICO_DATABASE_URL"] ?? "";
  const production = isProduction(env);

  if (dsn === "") {
    if (production) {
      return {
        mode: "memory",
        warnings: [],
        errors: [
          "PORTICO_ENV=production 但未配置 PORTICO_DATABASE_URL。\n" +
            "生产环境必须有持久化的审计与幂等记录，否则进程重启后审计全丢、幂等失效。",
        ],
      };
    }
    return {
      mode: "memory",
      warnings: ["未配置 PORTICO_DATABASE_URL：审计与幂等记录只在内存里，进程重启即丢失"],
      errors: [],
    };
  }

  return { mode: "postgres", warnings: [], errors: [] };
}

export interface PreflightOptions {
  readonly schema: string;
  readonly env: StoreEnv;
  /** 便于测试注入；默认如实查询 pg_roles。 */
  readonly probeSuperuser?: () => Promise<boolean>;
  /** 便于测试注入；默认查询本 schema 下对象（表/schema/两个函数）的属主与成员关系。 */
  readonly probeObjectOwner?: () => Promise<boolean>;
}

export interface PreflightResult {
  readonly warnings: readonly string[];
  readonly superuser: boolean;
  /** 当前账号是否为 schema 下某张表的属主（§16.5）。 */
  readonly objectOwner: boolean;
  readonly version: number;
}

/**
 * 连上库之后的启动期检查。
 *
 * 抛错就意味着"不要启动"：迁移没跑、或者生产环境用了超级用户。
 */
export async function preflight(pool: StorePool, options: PreflightOptions): Promise<PreflightResult> {
  const expected = latestVersion();
  const actual = await pool.withClient((client) => currentVersion(client, options.schema));

  if (actual < expected) {
    throw new Error(
      `数据库迁移未执行到最新版本：当前 ${String(actual)}，需要 ${String(expected)}。` +
        "请先运行 `pnpm db:migrate`；运行时不会自动迁移。",
    );
  }

  // C-1（§14 第 1 条）：超级用户检查与迁移版本无关，必须每次都执行。
  // 原来 actual > expected 的分支直接 return，把这项检查整个跳过了——
  // 而"代码比库旧"正是滚动升级时最常见的生产场景。
  const superuser = await probeSuperuser(pool, options);
  if (superuser && isProduction(options.env)) {
    throw new Error(
      "PORTICO_ENV=production 但连接账号是超级用户。\n" +
        "超级用户可以绕过审计表的追加限制（禁用触发器），生产环境必须用受限角色，见 packages/store-postgres/sql/roles.sql。",
    );
  }

  const warnings: string[] = [];
  if (actual > expected) {
    // §14 第 1 条：代码不认识新的表结构时**拒绝启动**，不再只是告警。
    // 旧代码写新表可能违反新增的约束，宁可让部署失败也不要写坏数据。
    throw new Error(
      `数据库迁移版本（${String(actual)}）高于本进程支持的版本（${String(expected)}）：` +
        "当前进程不认识这些表结构，拒绝启动。请部署与数据库匹配的版本，或等待升级完成。",
    );
  }

  if (superuser) {
    warnings.push("连接账号是超级用户：开发环境可用，但审计的\"只能追加\"不防人为篡改");
  }

  // §16.5 / M-5：对象属主（含通过成员关系间接拿到权限的）同样能禁用触发器，生产环境一并拒绝
  const objectOwner = await probeObjectOwner(pool, options);
  if (objectOwner) {
    if (isProduction(options.env)) {
      throw new Error(
        "PORTICO_ENV=production 但连接账号是 portico schema 下某些对象的属主（或是属主的成员）。\n" +
          "属主可以 ALTER TABLE … DISABLE TRIGGER、CREATE OR REPLACE 掉 purge_expired、" +
          "甚至整个 schema，审计的\"只能追加\"就形同虚设；" +
          "生产环境必须用与这些属主无成员关系的受限角色连接，见 packages/store-postgres/sql/roles.sql。",
      );
    }
    warnings.push(
      "连接账号是 portico schema 下对象（表/schema/函数）的属主或其成员：开发环境可用，但审计不防人为篡改",
    );
  }

  return { warnings, superuser, version: actual, objectOwner };
}

async function probeSuperuser(pool: StorePool, options: PreflightOptions): Promise<boolean> {
  return options.probeSuperuser === undefined ? isSuperuser(pool) : options.probeSuperuser();
}

async function probeObjectOwner(pool: StorePool, options: PreflightOptions): Promise<boolean> {
  return options.probeObjectOwner === undefined ? isObjectOwner(pool) : options.probeObjectOwner();
}

export interface OpenedStores {
  readonly mode: StoreMode;
  readonly audit: AuditSink;
  readonly idempotency: IdempotencyStore;
  readonly warnings: readonly string[];
  /** Postgres 模式下的连接池（db 策略来源要用同一个池）；内存模式为 null。 */
  readonly pool: StorePool | null;
  /** Postgres 模式下才有；内存模式是个空实现。 */
  close(): Promise<void>;
}

export interface OpenStoresOptions {
  readonly logger?: (message: string) => void;
  /** 是否在连接后自动执行迁移。**只给 smoke 用**：运行时绝不自动迁移。 */
  readonly migrateFirst?: boolean;
}

/**
 * 按环境变量打开存储。返回前已经做完所有启动期检查。
 *
 * 抛出的错误就是"拒绝启动"的原因，调用方打印后以退出码 1 结束。
 */
export async function openStoresFromEnv(
  env: StoreEnv,
  options: OpenStoresOptions = {},
): Promise<OpenedStores> {
  const plan = planStores(env);
  // 默认不打印：往哪写日志由调用方决定
  const logger =
    options.logger ??
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- 参数是为对齐签名
    ((_message: string): void => {
      // 有意为空
    });

  if (plan.errors.length > 0) {
    throw new Error(plan.errors.join("\n"));
  }
  for (const warning of plan.warnings) {
    logger(`[配置] ${warning}`);
  }

  if (plan.mode === "memory") {
    // 延迟 import：内存实现来自 runtime，这里只是为了少一层静态依赖
    const { MemoryAuditSink, MemoryIdempotencyStore } = await import("@portico/runtime");
    return {
      mode: "memory",
      audit: new MemoryAuditSink(),
      idempotency: new MemoryIdempotencyStore(),
      warnings: plan.warnings,
      pool: null,
      close: (): Promise<void> => Promise.resolve(),
    };
  }

  const schema = env["PORTICO_DB_SCHEMA"] ?? undefined;
  const pool = new StorePool({
    connectionString: env["PORTICO_DATABASE_URL"] ?? "",
    ...(schema === undefined ? {} : { schema }),
    max: poolMaxFromEnv(env),
    applicationName: "portico-runtime",
  });

  try {
    if (options.migrateFirst === true) {
      const result = await pool.withClient((client) =>
        migrate(client, schema === undefined ? {} : { schema }),
      );
      logger(`[配置] 已执行迁移：应用 ${result.applied.map(String).join(", ") || "无"}`);
    }

    const checked = await preflight(pool, {
      schema: pool.schema,
      env,
    });
    for (const warning of checked.warnings) {
      logger(`[配置] ${warning}`);
    }

    return {
      mode: "postgres",
      audit: new PostgresAuditSink(pool),
      idempotency: new PostgresIdempotencyStore(pool),
      warnings: [...plan.warnings, ...checked.warnings],
      pool,
      close: (): Promise<void> => pool.close(),
    };
  } catch (error) {
    // 打不开就关掉，别把连接泄漏到进程退出之前
    await pool.close();
    // 迁移 checksum 冲突的文案是我们自己写的，不含连接串，原样抛出
    if (error instanceof MigrationChecksumError) {
      throw error;
    }
    // 其余错误（建连失败、preflight 拒绝）在向上抛之前统一脱敏：
    // pg 的文案里带主机与用户名，而 new URL() 的 input 属性会带整条原文（含口令）
    throw redactConnectionError(error, env["PORTICO_DATABASE_URL"]);
  }
}
