/// <reference types="@cloudflare/vitest-pool-workers/types" />
import type { D1Migration } from "cloudflare:test";
import type { Bindings } from "../src/env.ts";

declare global {
  namespace Cloudflare {
    /** `cloudflare:workers` の `env` の型。テスト専用のバインディングを含む。 */
    interface Env extends Bindings {
      TEST_MIGRATIONS: D1Migration[];
      /** S3 互換サーバーとの結合テストの接続先。`S3_TEST_ENDPOINT` が無ければ undefined */
      S3_TEST?: {
        endpoint: string;
        bucket: string;
        region: string;
        accessKeyId: string;
        secretAccessKey: string;
        publicBaseUrl?: string;
      };
    }
  }
}
