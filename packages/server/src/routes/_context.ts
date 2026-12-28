import type { Context } from "hono";
import type { CacheContext } from "../cache/index.ts";
import { ConfigError, getConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import { getGoogleTokenProviderFromEnv } from "../google/index.ts";
import type { ParseEnv } from "../middleware/parse.ts";
import { createSheetsClient } from "../sheets/index.ts";

/**
 * リクエストからキャッシュの読み取りに必要な情報を組み立てる。
 * Google の認証情報は、シートを読む必要が生じるまで参照しない。
 */
export function cacheContextFromHono(c: Context<ParseEnv>): CacheContext {
  const { env } = c;
  const db = createDb(env.DB);
  return {
    db,
    env,
    async getSheetsClient() {
      const spreadsheetId = await getConfig(db, env, "spreadsheet_id");
      if (spreadsheetId === undefined) {
        throw new ConfigError("設定 spreadsheet_id が設定されていません");
      }
      return createSheetsClient({
        spreadsheetId,
        tokenProvider: await getGoogleTokenProviderFromEnv(db, env),
      });
    },
    waitUntil: (promise) => {
      c.executionCtx.waitUntil(promise);
    },
  };
}
