import { defineConfig } from "vitest/config";

// 各包自带 vitest.config.ts（test.name 用于区分输出），
// 根配置只负责把它们聚合成一次运行：pnpm test === vitest run。
export default defineConfig({
  test: {
    projects: ["packages/*", "examples/*"],
  },
});
