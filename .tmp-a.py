import io

p = "packages/store-postgres/src/audit.ts"
s = io.open(p, encoding="utf-8").read()

# 让 recordWith 变成模块级函数，类方法委托给它
s = s.replace(
    """  async recordWith(client: Queryable, input: AuditRecordInput): Promise<AuditEvent> {
    const occurredAt = input.occurredAt ?? new Date();
    const eventId = PostgresAuditSink.newEventId();

    const result = await client.query<AuditRow>(""",
    """  async recordWith(client: Queryable, input: AuditRecordInput): Promise<AuditEvent> {
    return insertAuditRow(client, input);
  }
}

/**
 * 用给定连接写一条审计（B-2 / §17）。
 *
 * 独立成函数而不是只做类方法：人工核对的 resolve 必须把"改幂等记录"和
 * "写审计"放进同一个事务，调用方手里只有 `PoolClient`，没有 `StorePool`。
 */
export async function insertAuditRow(
  client: Queryable,
  input: AuditRecordInput,
): Promise<AuditEvent> {
  {
    const occurredAt = input.occurredAt ?? new Date();
    const eventId = `evt_${newAuditEventId().replace(/^evt_/, "")}`;

    const result = await client.query<AuditRow>(""",
)
io.open(p, "w", encoding="utf-8").write(s)
print("step1")
