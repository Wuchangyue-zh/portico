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
  // reset 必须真的清空：契约用例里有"清空后重新占位"的场景（C-2 的 trace 用例）。
  // 用一个可替换的当前实例来实现，接口本身不需要额外的 clear 方法。
  let audit = new MemoryAuditSink();
  let idempotency = new MemoryIdempotencyStore();
  return Promise.resolve({
    get audit() {
      return audit;
    },
    get idempotency() {
      return idempotency;
    },
    reset: (): Promise<void> => {
      audit = new MemoryAuditSink();
      idempotency = new MemoryIdempotencyStore();
      return Promise.resolve();
    },
  });
}

runAuditSinkSuite("内存实现", makeFixture);
runIdempotencySuite("内存实现", makeFixture);
