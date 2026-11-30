import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "@portico/store-postgres",
    environment: "node",
    include: ["test/**/*.test.ts"],
  },
});
