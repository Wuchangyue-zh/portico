/**
 * 连接池与 schema 处理。
 *
 * 设计 §12 第 8 条：
 *   - `pg.Pool` 上限默认 10，可用 `PORTICO_DB_POOL_MAX` 调整；
 *   - 查询超时默认 5 秒（`statement_timeout`）；
 *   - 拿到连接后先执行 `SET search_path`，**不在连接串里拼 schema**。
 *
 * 为什么每次都 SET：`search_path` 是会话级的，而连接池会把连接复用给别的
 * 请求。每次取用都设一遍是幂等的，成本只有一次往返。
 */
import { Pool } from "pg";
import type { PoolClient, PoolConfig, QueryResult, QueryResultRow } from "pg";

/** 默认 schema。测试会换成 `portico_test_<随机>`。 */
export const DEFAULT_SCHEMA = "portico";

/** 默认查询超时：5 秒。审计与幂等单条 SQL 都应该是毫秒级。 */
export const DEFAULT_STATEMENT_TIMEOUT_MS = 5_000;

/** 默认连接池上限（设计 §12 第 8 条）。 */
export const DEFAULT_POOL_MAX = 10;

const SCHEMA_PATTERN = /^[a-z_][a-z0-9_]*$/;

/**
 * 校验并返回可安全内插的 schema 名。
 *
 * schema 名是标识符，不能参数化，只能拼进 SQL。所以这里用白名单正则挡住一切
 * 非 `[a-z0-9_]` 的字符；不合法直接抛，绝不"清洗后使用"。
 */
export function assertSchemaName(schema: string): string {
  if (!SCHEMA_PATTERN.test(schema)) {
    throw new Error(`非法 schema 名：${JSON.stringify(schema)}（只允许 [a-z_][a-z0-9_]*）`);
  }
  // 再加一条：不接受保留名，避免把 pg_catalog 之类的东西指过去
  if (schema === "pg_catalog" || schema === "information_schema" || schema === "pg_temp") {
    throw new Error(`不允许使用系统 schema：${schema}`);
  }
  return schema;
}

export interface StorePoolOptions {
  /** 连接串只从环境变量来，不在代码里拼。 */
  readonly connectionString: string;
  readonly schema?: string;
  readonly max?: number;
  readonly statementTimeoutMs?: number;
  /** 便于测试注入；生产环境不要用。 */
  readonly applicationName?: string;
}

function positiveIntFromEnv(value: string | undefined, fallback: number): number {
  if (value === undefined || value === "") {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`配置项不是正整数：${JSON.stringify(value)}`);
  }
  return parsed;
}

/** 从环境变量读连接池上限（`PORTICO_DB_POOL_MAX`）。 */
export function poolMaxFromEnv(env: Record<string, string | undefined>): number {
  return positiveIntFromEnv(env["PORTICO_DB_POOL_MAX"], DEFAULT_POOL_MAX);
}

/** 一个已经绑定 schema 的池子。所有查询都经它，保证 `search_path` 已设。 */
export class StorePool {
  readonly schema: string;
  readonly #pool: Pool;

  constructor(options: StorePoolOptions) {
    this.schema = assertSchemaName(options.schema ?? DEFAULT_SCHEMA);

    const config: PoolConfig = {
      connectionString: options.connectionString,
      max: options.max ?? DEFAULT_POOL_MAX,
      // statement_timeout 由服务端强制；query_timeout 是驱动侧的兜底
      statement_timeout: options.statementTimeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS,
      application_name: options.applicationName ?? "portico",
    };
    this.#pool = new Pool(config);

    // 池里的错误事件必须有人监听，否则 socket 出错会变成未捕获异常打掉进程
    this.#pool.on("error", () => {
      // 具体错误由发起查询的那次调用感知；这里只是防止事件无人接手
    });
  }

  /** 取一条连接，先设 `search_path`，再交给回调。 */
  async withClient<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.#pool.connect();
    try {
      await client.query(`SET search_path TO ${this.schema}, pg_catalog`);
      return await run(client);
    } finally {
      client.release();
    }
  }

  /** 便捷查询：内部走 withClient，因此 `search_path` 一定是对的。 */
  async query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    values: readonly unknown[] = [],
  ): Promise<QueryResult<T>> {
    return this.withClient((client) => client.query<T>(text, [...values]));
  }

  /** 事务：同一个 client 上 BEGIN/COMMIT，出错回滚。 */
  async transaction<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
    return this.withClient(async (client) => {
      await client.query("BEGIN");
      try {
        const result = await run(client);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    });
  }

  /** 连接探针：只验证能不能连上，不产生任何写入。 */
  async ping(): Promise<void> {
    await this.query("SELECT 1");
  }

  async close(): Promise<void> {
    await this.#pool.end();
  }
}

/** 连上之后读当前账号是否是超级用户（设计 §6 的启动期检查用）。 */
export async function isSuperuser(pool: StorePool): Promise<boolean> {
  const result = await pool.query<{ rolsuper: boolean }>(
    "SELECT rolsuper FROM pg_roles WHERE rolname = current_user",
  );
  return result.rows[0]?.rolsuper === true;
}
