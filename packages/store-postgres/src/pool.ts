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

/**
 * 建连超时：5 秒（§14 第 6 条）。
 *
 * 没有它时 pg-pool 会无限等（默认 0），而 `statement_timeout` **不覆盖建连阶段**。
 * 数据库主机不可达或连接池被占满时，请求会一直挂着——这正是"过期快照覆盖已
 * 完成结果"那个竞态的前提之一。
 */
export const DEFAULT_CONNECTION_TIMEOUT_MS = 5_000;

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
  readonly connectionTimeoutMs?: number;
  /** 便于测试注入；生产环境不要用。 */
  readonly applicationName?: string;
}

/**
 * 连接串解析后的一层包装（§14 第 7 条）。
 *
 * `new URL()` 在非法连接串上抛的 `ERR_INVALID_URL` 会把**完整原文**放进
 * `err.input`，`util.inspect` 与 `JSON.stringify` 都会把它带出来——口令就在里面。
 * `pg-connection-string` 自己会把这个字段改成 `*****REDACTED*****`，但不能指望
 * 每个调用路径都经过它（例如我们自己想在构造池之前校验 DSN）。
 * 所以这里先自己解析一次，失败时抛一个不含原文的错误。
 */
export function resolveConnectionString(connectionString: string): void {
  try {
    // 只用它做校验：协议与主机必须能被解析
    const parsed = new URL(connectionString);
    if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
      throw new Error("协议不是 postgres:// 或 postgresql://");
    }
  } catch {
    // 有意不带 cause：原始错误的 input 属性里是整条连接串（含口令），
    // 任何形式的透传都可能把它带到日志或终端里。
    throw new Error(
      "数据库连接串格式不合法（协议需为 postgres:// 或 postgresql://，且主机与端口可解析）。" +
        "为避免泄露口令，这里不输出原文；请检查 .env 里的 PORTICO_DATABASE_URL。",
    );
  }
}

/**
 * 把与连接串有关的错误脱敏成可以安全外抛/记日志的形状。
 *
 * 只保留"发生了什么"（错误类型 + 原始文案里去掉所有口令片段后的部分），
 * 不保留 `input` / `connectionString` 这类会带出原文的自定义属性。
 */
export function redactConnectionError(error: unknown, connectionString?: string): Error {
  const message = error instanceof Error ? error.message : String(error);
  const secrets = collectSecrets(connectionString, message);

  let safe = message;
  for (const secret of secrets) {
    safe = safe.split(secret).join("*****");
  }

  const redacted = new Error(safe);
  if (error instanceof Error) {
    redacted.name = error.name;
    // 不透传 stack：那里的 value 预览也可能带上原文
    redacted.stack = `${redacted.name}: ${safe}`;
  }
  return redacted;
}

/**
 * 从连接串与待脱敏文本里取出所有需要抹掉的字符串。
 *
 * 两处来源都要看：
 *   - 已知的连接串（URL 解析出的口令 + 正则兜底，后者能处理口令里有裸 `@` 的情况）；
 *   - 文本本身出现的 `scheme://user:pass@`（错误文案里可能嵌着另一条连接串）。
 * 长的先替换：否则先把 `abc` 抹掉会让 `abcdef` 的剩余部分露出来。
 */
function collectSecrets(connectionString: string | undefined, text: string): string[] {
  const secrets = new Set<string>();

  const harvest = (candidate: string | undefined): void => {
    if (candidate === undefined || candidate === "") {
      return;
    }
    secrets.add(candidate);
    try {
      const parsed = new URL(candidate);
      if (parsed.password !== "") {
        secrets.add(parsed.password);
        try {
          secrets.add(decodeURIComponent(parsed.password));
        } catch {
          // 口令里有非法百分号编码时忽略
        }
      }
    } catch {
      // 解析失败就走下面的正则
    }
    const match = /:\/\/([^:/@\s]+):([^@\s]*)@/.exec(candidate);
    const password = match?.[2];
    if (password !== undefined && password !== "") {
      secrets.add(password);
      try {
        secrets.add(decodeURIComponent(password));
      } catch {
        // 同上
      }
    }
  };

  harvest(connectionString);
  // 文本里出现的每一条连接串也一并收集
  for (const found of text.match(/[a-z][a-z0-9+.-]*:\/\/[^\s"']+/gi) ?? []) {
    harvest(found);
  }

  return [...secrets].sort((left, right) => right.length - left.length);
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
  /** 构造时用的 pg 配置。只读快照，供测试断言"参数确实生效"。 */
  readonly poolOptions: Readonly<PoolConfig>;

  constructor(options: StorePoolOptions) {
    this.schema = assertSchemaName(options.schema ?? DEFAULT_SCHEMA);

    // 先用我们自己的一层校验把非法 DSN 拦在构造池之前：
    // 这样错误信息不会带上 new URL() 的 input 属性（里面有口令）。
    resolveConnectionString(options.connectionString);

    const statementTimeoutMs = options.statementTimeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS;
    const config: PoolConfig = {
      connectionString: options.connectionString,
      max: options.max ?? DEFAULT_POOL_MAX,
      // 建连阶段的上限：statement_timeout 不覆盖这段
      connectionTimeoutMillis: options.connectionTimeoutMs ?? DEFAULT_CONNECTION_TIMEOUT_MS,
      // 服务端强制的语句超时
      statement_timeout: statementTimeoutMs,
      // 驱动侧兜底：与 statement_timeout 保持一致，避免两边不一致导致
      // "服务端还没返回、驱动先放弃"的模糊状态
      query_timeout: statementTimeoutMs,
      application_name: options.applicationName ?? "portico",
    };
    this.poolOptions = Object.freeze({ ...config });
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

/**
 * 当前账号是不是 schema 下任一表的属主（§16.5 / S-7）。
 *
 * 属主可以 `ALTER TABLE … DISABLE TRIGGER`，审计"只能追加"就形同虚设。
 * 生产环境必须用非属主的受限角色连接。
 */
export async function isTableOwner(pool: StorePool): Promise<boolean> {
  const result = await pool.query<{ owned: boolean }>(
    `SELECT EXISTS (
       SELECT 1
         FROM pg_tables t
         JOIN pg_roles r ON r.rolname = current_user
        WHERE t.schemaname = $1 AND t.tableowner = r.rolname
     ) AS owned`,
    [pool.schema],
  );
  return result.rows[0]?.owned === true;
}

/** 连上之后读当前账号是否是超级用户（设计 §6 的启动期检查用）。 */
export async function isSuperuser(pool: StorePool): Promise<boolean> {
  const result = await pool.query<{ rolsuper: boolean }>(
    "SELECT rolsuper FROM pg_roles WHERE rolname = current_user",
  );
  return result.rows[0]?.rolsuper === true;
}
