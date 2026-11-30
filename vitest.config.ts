import { defineConfig } from "vitest/config";

// Integration tests share the same account-wide command lease as the CLI.
export default defineConfig({
  test: { maxWorkers: 1, fileParallelism: false, include: ["packages/**/src/**/*.test.ts"] },
});
