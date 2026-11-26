/**
 * 冒烟入口：`pnpm smoke:node`。
 *
 * 目的只有一个 —— 证明「源码由 Node 直接运行、不加构建步骤」这条约定真的成立：
 *   - node 能对 .ts 源码做类型擦除（不靠 tsc、不靠 tsx）；
 *   - 跨包导入能按包名解析到工作区内另一个包的 src/*.ts；
 *   - 相对/包内导入都带 .ts 扩展名。
 * 这里只打印各包标识，不碰任何业务逻辑。
 */
import { PACKAGE_ID as CONTRACT_PACKAGE_ID } from "@portico/contract";
import { PACKAGE_ID as RUNTIME_PACKAGE_ID } from "@portico/runtime";

import { PACKAGE_ID } from "./index.ts";

const entries: readonly (readonly [string, string])[] = [
  ["@portico/contract", CONTRACT_PACKAGE_ID],
  ["@portico/runtime", RUNTIME_PACKAGE_ID],
  ["@portico/mock-legacy", PACKAGE_ID],
];

for (const [expected, actual] of entries) {
  if (expected !== actual) {
    throw new Error(`包标识不符：期望 ${expected}，实际 ${actual}`);
  }
  console.log(`${expected} => ${actual}`);
}

console.log(`node ${process.version}：跨包导入与类型擦除均正常`);
