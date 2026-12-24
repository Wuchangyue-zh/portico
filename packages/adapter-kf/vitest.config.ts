import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "@portico/adapter-kf",
    environment: "node",
    include: ["test/**/*.test.ts"],
  },
});
