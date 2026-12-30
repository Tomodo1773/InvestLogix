import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    globalSetup: ["./tests/global-setup.ts"],
    setupFiles: ["./tests/setup.ts"],
    // 1つのPostgresコンテナを共有するため、ファイルを並列に流さない
    fileParallelism: false,
  },
})
