import {
  cloudflareTest,
  readD1Migrations,
} from "@cloudflare/vitest-pool-workers";
import { defineConfig, mergeConfig } from "vitest/config";
import shared from "../../vitest.shared.ts";

const root = import.meta.dirname;

/** 結合テスト（src/storage/s3.integration.test.ts）の接続先。未指定なら実行しない */
const { env } = process;
const s3Test: Record<string, Record<string, string>> = env.S3_TEST_ENDPOINT
  ? {
      S3_TEST: {
        endpoint: env.S3_TEST_ENDPOINT,
        bucket: env.S3_TEST_BUCKET ?? "",
        region: env.S3_TEST_REGION ?? "",
        accessKeyId: env.S3_TEST_ACCESS_KEY_ID ?? "",
        secretAccessKey: env.S3_TEST_SECRET_ACCESS_KEY ?? "",
        ...(env.S3_TEST_PUBLIC_BASE_URL && {
          publicBaseUrl: env.S3_TEST_PUBLIC_BASE_URL,
        }),
      },
    }
  : {};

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
            ...s3Test,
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
