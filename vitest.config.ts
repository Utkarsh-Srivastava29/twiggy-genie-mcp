import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    env: { DATABASE_PATH: ":memory:", SIM_MINUTE_MS: "1000", LLM_PROVIDER: "offline" },
    pool: "forks",
    testTimeout: 20000,
  },
});
