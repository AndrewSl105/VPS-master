import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    setupFiles: ["./test/setup.ts"],
    // Real-service tests (Docker, MinIO) run with `pnpm test:integration`.
    exclude: ["**/node_modules/**", "test/integration/**"],
    // One SQLite file per worker process; tests in a file share it.
    pool: "forks",
    testTimeout: 20_000,
  },
});
