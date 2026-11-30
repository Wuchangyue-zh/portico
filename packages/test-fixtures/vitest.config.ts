import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "@portico/test-fixtures",
    environment: "node",
    include: ["test/**/*.test.ts"],
  },
});
