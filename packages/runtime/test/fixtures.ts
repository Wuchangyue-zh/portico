/**
 * runtime 测试的共享夹具。
 *
 * 组织目录、账号、密钥与查询区间来自 runtime 的 test-support 子路径——与
 * examples/mock-legacy/test 用的是同一份，避免"同一批测试名、不同组主体"。
 * 这里只补 runtime 侧的接线。
 */
import {
  EXAMPLES,
  NOV_RANGE,
  REPO_ROOT,
  SECRET,
  makeDirectory,
  makeRegistry,
} from "../src/testing/fixtures.ts";
import type { IdentityProvider } from "../src/index.ts";
import { makeIdp as makeIdpFrom } from "../src/testing/fixtures.ts";
import type { Actor } from "../src/index.ts";

export { EXAMPLES, NOV_RANGE, REPO_ROOT, SECRET, makeDirectory, makeRegistry };

/** 保留旧签名，调用方不必到处改。 */
export function makeIdp(directory = makeDirectory()): IdentityProvider {
  return makeIdpFrom(directory);
}

export function actorFor(idp: IdentityProvider, subjectId: string): Actor {
  return idp.authenticate(idp.issue(subjectId));
}
