/**
 * 迁移执行器。
 *
 * 设计 §7：迁移脚本放在 `migrations/NNNN_name.sql`，每个文件在一个事务里执行；
 * 已执行过的文件 checksum 变了就拒绝执行。
 *
 * 并发的两个执行器（例如两个 Pod 同时启动、或 CI 与本地同时跑）必须串行化，
 * 否则两边都会看到"这个版本还没应用"，然后其中一个撞主键。用 Postgres 的
 * **会话级** advisory lock 把整次迁移串起来：拿到锁的跑完，另一个再跑时
 * 已经看不到待应用的迁移。
 */
import { readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { PoolClient } from "pg";

import { checksumMatches, checksumOf } from "./checksum.ts";
import { DEFAULT_SCHEMA, assertSchemaName } from "./pool.ts";

/** 迁移目录：本包的 migrations/。 */
export const MIGRATIONS_DIR = join(fileURLToPath(import.meta.url), "..", "..", "migrations");

/** advisory lock 的键：任意固定整数，只要全局唯一即可。 */
export const MIGRATION_LOCK_KEY = 8_072_026_113;

const MIGRATION_FILE = /^(\d{4})_([a-z0-9_]+)\.sql$/;

/** 会被替换进 SQL 的占位符。 */
const SCHEMA_PLACEHOLDER = "{{schema}}";

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly checksum: string;
  readonly sql: string;
}

export interface AppliedMigration {
  readonly version: number;
  readonly name: string;
  readonly checksum: string;
}

export class MigrationChecksumError extends Error {
  constructor(version: number, name: string) {
    super(
      `迁移 ${String(version)}_${name} 已执行过，但文件内容变了（checksum 不一致）。` +
        "已应用的迁移不能修改：请新增一个迁移文件，而不是改旧的。",
    );
    this.name = "MigrationChecksumError";
  }
}

/** 读出并校验 migrations 目录里的所有迁移，按版本号排序。 */
export function loadMigrations(directory: string = MIGRATIONS_DIR): Migration[] {
  const files = readdirSync(directory)
    .filter((file) => file.endsWith(".sql"))
    .sort();

  const migrations: Migration[] = [];
  const seen = new Set<number>();

  for (const file of files) {
    const match = MIGRATION_FILE.exec(file);
    if (match === null) {
      throw new Error(`迁移文件名不合规：${basename(file)}（应为 NNNN_name.sql）`);
    }
    const version = Number(match[1]);
    const name = match[2] ?? "";
    if (seen.has(version)) {
      throw new Error(`迁移版本号重复：${String(version)}`);
    }
    seen.add(version);

    const raw = readFileSync(join(directory, file), "utf8");
    migrations.push({
      version,
      name,
      // checksum 在计算前先把 CRLF 统一成 LF（§15 第 2 条 / S-10）：
      // Windows 与 Linux 检出会给出不同字节，不归一就会把"没改过"误判成"改过"。
      checksum: checksumOf(raw),
      sql: raw,
    });
  }

  return migrations.sort((left, right) => left.version - right.version);
}

/** 把 `{{schema}}` 换成目标 schema。schema 名已经过白名单校验。 */
export function renderMigration(migration: Migration, schema: string): string {
  assertSchemaName(schema);
  return migration.sql.split(SCHEMA_PLACEHOLDER).join(schema);
}

/** 引导：确保 schema 与 schema_migrations 存在。与 0001 里的 DDL 幂等重复。 */
export async function bootstrap(client: PoolClient, schema: string): Promise<void> {
  assertSchemaName(schema);
  await client.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
  await client.query(`
    CREATE TABLE IF NOT EXISTS ${schema}.schema_migrations (
      version     integer     PRIMARY KEY,
      name        text        NOT NULL,
      checksum    text        NOT NULL,
      applied_at  timestamptz NOT NULL DEFAULT now()
    )
  `);
}

/** 读取已应用的迁移。 */
export async function appliedMigrations(
  client: PoolClient,
  schema: string,
): Promise<AppliedMigration[]> {
  assertSchemaName(schema);
  const result = await client.query<AppliedMigration>(
    `SELECT version, name, checksum FROM ${schema}.schema_migrations ORDER BY version`,
  );
  return result.rows;
}

export interface MigrateOptions {
  readonly schema?: string;
  readonly directory?: string;
  /** 便于测试注入"文件内容被改过"的场景；默认 false 表示真正的执行。 */
  readonly dryRun?: boolean;
}

export interface MigrateResult {
  readonly applied: number[];
  readonly skipped: number[];
  readonly schema: string;
}

/**
 * 执行全部待应用的迁移。
 *
 * 传入的是一个**已取出连接**的 PoolClient：advisory lock 是会话级的，
 * 必须与真正执行 DDL 用的是同一个会话。
 */
export async function migrate(
  client: PoolClient,
  options: MigrateOptions = {},
): Promise<MigrateResult> {
  const schema = assertSchemaName(options.schema ?? DEFAULT_SCHEMA);
  const migrations = loadMigrations(options.directory);

  await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
  // 第 9 轮遗留项：ROLLBACK 或解锁失败时，调用方必须看到**原始**错误。
  // 连接坏了时会话级 advisory lock 会随连接关闭自动释放；迁移失败会让启动或 CLI
  // 直接退出并关池，所以坏连接不会被后续请求复用。
  let result: MigrateResult;
  try {
    await bootstrap(client, schema);
    const already = await appliedMigrations(client, schema);
    const appliedByVersion = new Map(already.map((row) => [row.version, row]));

    const applied: number[] = [];
    const skipped: number[] = [];

    for (const migration of migrations) {
      const existing = appliedByVersion.get(migration.version);
      if (existing !== undefined) {
        // 兼容旧记录：先比规范化结果，再比原始字节（旧库可能是按 CRLF 记的）
        if (!checksumMatches(existing.checksum, migration.sql)) {
          throw new MigrationChecksumError(migration.version, migration.name);
        }
        skipped.push(migration.version);
        continue;
      }

      if (options.dryRun === true) {
        applied.push(migration.version);
        continue;
      }

      // 每个文件一个事务：中途失败不会留下半个 schema
      await client.query("BEGIN");
      try {
        await client.query(renderMigration(migration, schema));
        await client.query(
          `INSERT INTO ${schema}.schema_migrations (version, name, checksum) VALUES ($1, $2, $3)`,
          [migration.version, migration.name, migration.checksum],
        );
        await client.query("COMMIT");
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // 原始错误优先；连接状态未知，由上面的说明兜底
        }
        throw error;
      }
      applied.push(migration.version);
    }

    result = { applied, skipped, schema };
  } catch (error) {
    try {
      await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]);
    } catch {
      // 原始错误优先
    }
    throw error;
  }
  // 成功路径上解锁失败要如实报告
  await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]);
  return result;
}

/** 最近一次迁移的版本号；空库返回 0。启动期的"迁移是否最新"检查用它。 */
export async function currentVersion(client: PoolClient, schema: string): Promise<number> {
  assertSchemaName(schema);
  const result = await client.query<{ version: number | null }>(
    `SELECT max(version) AS version FROM ${schema}.schema_migrations`,
  );
  return result.rows[0]?.version ?? 0;
}

/** 代码里期望的最新版本号（= 仓库里最大的迁移文件编号）。 */
export function latestVersion(directory: string = MIGRATIONS_DIR): number {
  const migrations = loadMigrations(directory);
  return migrations.length === 0 ? 0 : (migrations.at(-1)?.version ?? 0);
}
