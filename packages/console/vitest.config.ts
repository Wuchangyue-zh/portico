import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "@portico/console",
    environment: "node",
    include: ["test/**/*.test.ts"],
    // 端到端测试连远端测试库，一个用例里有十几次 HTTP + 数据库往返，默认 5 秒不够
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
