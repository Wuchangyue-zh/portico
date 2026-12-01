import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "@portico/im-bot",
    environment: "node",
    include: ["test/**/*.test.ts"],
  },
});
