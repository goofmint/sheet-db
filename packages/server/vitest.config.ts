import {
  cloudflareTest,
  readD1Migrations,
} from "@cloudflare/vitest-pool-workers";
import { defineConfig, mergeConfig } from "vitest/config";
import shared from "../../vitest.shared.ts";

const root = import.meta.dirname;

export default mergeConfig(
  shared,
  defineConfig({
    plugins: [
      cloudflareTest(async () => ({
        wrangler: { configPath: `${root}/wrangler.toml` },
        miniflare: {
          // vitest-pool-workers 0.23.0 同梱の workerd が対応する最新の日付。
          // wrangler.toml の日付（2026-12-17）では起動できないため、テストだけ下げる
          compatibilityDate: "2026-08-22",
          d1Databases: ["DB"],
          // test/apply-migrations.ts がテストファイルごとに適用する
          bindings: {
            TEST_MIGRATIONS: await readD1Migrations(`${root}/drizzle`),
          },
        },
      })),
    ],
    test: {
      setupFiles: ["./test/apply-migrations.ts"],
      // Workers ランタイムでは v8 カバレッジを取得できない
      coverage: { provider: "istanbul" },
    },
  }),
);
