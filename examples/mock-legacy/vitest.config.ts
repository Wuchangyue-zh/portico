import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "@portico/mock-legacy",
    environment: "node",
    include: ["test/**/*.test.ts"],
  },
});
