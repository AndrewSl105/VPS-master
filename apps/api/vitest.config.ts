import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    setupFiles: ["./test/setup.ts"],
    // One SQLite file per worker process; tests in a file share it.
    pool: "forks",
    testTimeout: 20_000,
  },
});
