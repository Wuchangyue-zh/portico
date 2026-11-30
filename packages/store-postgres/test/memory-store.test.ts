/**
 * 内存实现跑同一套接口测试。
 *
 * 放在 store-postgres 包里，是为了让"内存实现"与"Postgres 实现"共用一份断言：
 * 两边跑的是同一个 `runAuditSinkSuite` / `runIdempotencySuite`。这也让这个包的
 * 测试在没有数据库时仍然有价值。
 */
import { MemoryAuditSink, MemoryIdempotencyStore } from "@portico/runtime";

import { runAuditSinkSuite, runIdempotencySuite } from "./store-contract.ts";
import type { StoreFixture } from "./store-contract.ts";

function makeFixture(): Promise<StoreFixture> {
  const audit = new MemoryAuditSink();
  const idempotency = new MemoryIdempotencyStore();
  return Promise.resolve({
    audit,
    idempotency,
    // 内存实现每个 fixture 都是新的，reset 不需要额外动作
    reset: (): Promise<void> => Promise.resolve(),
  });
}

runAuditSinkSuite("内存实现", makeFixture);
runIdempotencySuite("内存实现", makeFixture);
