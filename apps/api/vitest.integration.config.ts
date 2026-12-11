import { defineConfig } from "vitest/config";

// `pnpm test:integration`: real services (Docker, MinIO). Kept out of `pnpm test`.
export default defineConfig({
  test: {
    environment: "node",
    include: ["test/integration/**/*.integration.test.ts"],
    setupFiles: ["./test/setup.integration.ts"],
    pool: "forks",
    testTimeout: 300_000,
    hookTimeout: 300_000,
  },
});
