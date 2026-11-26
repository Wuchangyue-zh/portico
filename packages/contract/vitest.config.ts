import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "@portico/contract",
    environment: "node",
    include: ["test/**/*.test.ts"],
  },
});
