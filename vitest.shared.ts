import { defineConfig } from "vitest/config";

/** 各パッケージの vitest.config.ts から mergeConfig で取り込む共通設定。 */
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    coverage: {
      enabled: true,
      provider: "v8",
      // テストから読み込まれないファイルも計測対象に含める
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts"],
      reporter: ["text", "lcov"],
      thresholds: {
        lines: 80,
        statements: 80,
        functions: 80,
        branches: 80,
      },
    },
  },
});
