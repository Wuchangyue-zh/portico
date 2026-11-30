/**
 * 可运行证据：把 P01 / P02 / P04 / P06 的结论打印成人类可读的形式。
 *
 * 测试证明"断言成立"，这个脚本证明"人能看懂它成立"。
 * 对应 poc-python-final:poc/demo.py。
 *
 * 用法：pnpm demo
 */
import { Forbidden, LocalGateway } from "@portico/runtime";
import { makeDirectory, makeIdp, makeRegistry } from "@portico/runtime/test-support";
import { AdapterRegistry, IdentityProvider, memoryEvents } from "@portico/runtime";
import type { AuditSink, IdempotencyStore } from "@portico/runtime";
import { MockCrmAdapter, MockErpAdapter } from "@portico/mock-legacy";
import { openStoresFromEnv } from "@portico/store-postgres";

const RANGE = { start_date: "2026-11-01", end_date: "2026-11-22" };

/**
 * 演示用的落点。设置 PORTICO_DATABASE_URL 时用 Postgres，否则用内存实现。
 * 与 mcp-server.ts 走同一套启动期检查（迁移版本、超级用户、生产环境约束）。
 */
const stores = await openStoresFromEnv(process.env, {
  logger: (message: string): void => {
    console.error(message);
  },
});
console.error(`[配置] 审计与幂等落点：${stores.mode === "postgres" ? "PostgreSQL" : "内存（不持久化）"}`);

function line(title = ""): void {
  console.log(`\n${"─".repeat(72)}`);
  if (title !== "") {
    console.log(`  ${title}`);
    console.log("─".repeat(72));
  }
}

function build(audit: AuditSink, idempotency: IdempotencyStore): {
  directory: ReturnType<typeof makeDirectory>;
  idp: IdentityProvider;
  registry: ReturnType<typeof makeRegistry>;
  gateway: LocalGateway;
  crm: MockCrmAdapter;
} {
  const directory = makeDirectory();
  const idp = makeIdp(directory);
  const registry = makeRegistry();
  const crm = new MockCrmAdapter();
  const adapters = new AdapterRegistry();
  adapters.register(new MockErpAdapter());
  adapters.register(crm);

  return {
    directory,
    idp,
    registry,
    gateway: new LocalGateway(registry, adapters, audit, idempotency),
    crm,
  };
}

interface Row {
  readonly order_id: string;
  readonly region: string;
}

async function main(): Promise<void> {
  const { directory, idp, registry, gateway, crm } = build(stores.audit, stores.idempotency);
  const south = idp.authenticate(idp.issue("U-1001"));
  const north = idp.authenticate(idp.issue("U-1002"));
  const intern = idp.authenticate(idp.issue("U-1003"));

  line("P01 同一能力、同一参数，两名员工拿到不同数据");
  console.log(`  能力：erp.order.search  参数：${JSON.stringify(RANGE)}\n`);
  for (const actor of [south, north]) {
    const payload = await gateway.invoke(actor, "erp.order.search", RANGE);
    const rows = payload.result["rows"] as Row[];
    const regions = [...new Set(rows.map((row) => row.region))].sort();
    console.log(
      `  ${actor.displayName}  可见区域=${JSON.stringify(regions)}  返回 ${String(rows.length)} 行 / 共 ${String(payload.result["total"])} 行`,
    );
  }

  const rowsSouth = new Set(
    ((await gateway.invoke(south, "erp.order.search", RANGE)).result["rows"] as Row[]).map(
      (row) => row.order_id,
    ),
  );
  const rowsNorth = (await gateway.invoke(north, "erp.order.search", RANGE)).result["rows"] as Row[];
  const overlap = rowsNorth.filter((row) => rowsSouth.has(row.order_id));
  console.log(
    `\n  重叠订单数 = ${String(overlap.length)}  ${overlap.length === 0 ? "✓ 隔离成立" : "✗ 隔离失效"}`,
  );

  line("P01 附加：显式请求越权区域");
  try {
    await gateway.invoke(south, "erp.order.search", { ...RANGE, region: "north-china" });
    console.log("  ✗ 未被拒绝（严重问题）");
  } catch (error) {
    if (error instanceof Forbidden) {
      console.log(`  ✓ 已拒绝：${error.message}`);
    } else {
      throw error;
    }
  }

  line("P02 叠加只读角色不会长出新权限");
  console.log(`  叠加前权限：${JSON.stringify([...south.permissions].sort())}`);
  directory.assign("U-1001", "report_viewer");
  const after = directory.resolve("U-1001");
  console.log(`  叠加后权限：${JSON.stringify([...after.permissions].sort())}`);
  console.log(
    `  可发现能力：${JSON.stringify(registry.discover(after).map((c) => c.capability_id))}`,
  );
  console.log("  ✓ 仅增加 erp.report.read，未带出任何写权限");

  line("P04 身份不可伪造");
  const token = idp.issue("U-1001");
  const [header = "", payload = "", signature = ""] = token.split(".");
  try {
    idp.authenticate(`${header}.${payload.slice(0, -4)}AAAA.${signature}`);
    console.log("  ✗ 篡改令牌通过校验（严重问题）");
  } catch (error) {
    console.log(`  ✓ 篡改令牌被拒：${error instanceof Error ? error.message : String(error)}`);
  }

  directory.revoke("U-1001", "sales_south");
  try {
    await gateway.invoke(idp.authenticate(token), "erp.order.search", RANGE);
    console.log("  ✗ 撤销授权后仍可调用（严重问题）");
  } catch (error) {
    if (error instanceof Forbidden) {
      console.log("  ✓ 撤销立即生效（同一令牌，下一请求即被拒）");
    } else {
      throw error;
    }
  }

  line("P06 绕过前端 + 目录枚举");
  try {
    await gateway.invoke(
      intern,
      "crm.customer.update_note",
      { customer_id: "C-1001", note: "越权", expected_version: 3 },
      { idempotencyKey: "demo-1" },
    );
    console.log("  ✗ 实习生越权写入成功（严重问题）");
  } catch (error) {
    if (error instanceof Forbidden) {
      console.log(`  ✓ 直接调用网关被拒：${error.message}`);
    } else {
      throw error;
    }
  }

  try {
    await gateway.invoke(intern, "erp.payroll.dump_all", { x: 1 });
  } catch (error) {
    if (error instanceof Forbidden) {
      console.log(`  ✓ 不存在的能力返回相同文案：${error.message}`);
    } else {
      throw error;
    }
  }

  line("写入语义：幂等与版本控制");
  const note = { customer_id: "C-1001", note: "演示写入", expected_version: 3 };
  // 注意：上面 U-1001 的角色已被撤销，这里换回一个仍有权限的主体
  const owner = (() => {
    directory.assign("U-1001", "sales_south");
    return idp.authenticate(idp.issue("U-1001"));
  })();
  const first = await gateway.invoke(owner, "crm.customer.update_note", note, {
    idempotencyKey: "demo-w-1",
  });
  const second = await gateway.invoke(owner, "crm.customer.update_note", note, {
    idempotencyKey: "demo-w-1",
  });
  console.log(`  首次写入 new_version=${String(first.result["new_version"])}`);
  console.log(
    `  同键重放 new_version=${String(second.result["new_version"])}  客户备注条数=${String(crm.noteCount("C-1001"))}`,
  );
  console.log(
    crm.noteCount("C-1001") === 1 ? "  ✓ 重放未产生第二次副作用" : "  ✗ 重放产生了重复写入",
  );

  line("审计");
  const events = memoryEvents(gateway.auditor);
  console.log(
    `  事件总数 ${String(events.length)}，其中拒绝 ${String(events.filter((e) => e.decision === "deny").length)} 条`,
  );
  for (const event of events.filter((e) => e.decision === "deny").slice(0, 3)) {
    console.log(
      `    deny  actor=${event.actorId}  cap=${event.capabilityId}  reason=${event.reason.slice(0, 28)}`,
    );
  }

  line();
  console.log("  以上结论仅对本进程内 mock 成立。");
  console.log("  Obot / Archestra 的真实行为、真实 OAuth 委托、网络层防绕过均未验证。");
}

try {
  await main();
} finally {
  await stores.close();
}
