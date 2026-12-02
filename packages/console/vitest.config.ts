import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "@portico/console",
    environment: "node",
    include: ["test/**/*.test.ts"],
  },
});
