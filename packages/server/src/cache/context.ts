import type { Context } from "hono";
import { ConfigError, getConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import type { AppEnv } from "../env.ts";
import { getGoogleTokenProviderFromEnv } from "../google/index.ts";
import { createSheetsClient } from "../sheets/index.ts";
import type { CacheContext } from "./read.ts";

/**
 * Hono のコンテキストから、キャッシュの読み取りに必要なものをそろえる。
 * Google の設定はシートを読むときに初めて参照し、未設定なら ConfigError になる。
 */
export function cacheContextFromHono<E extends AppEnv>(
  c: Context<E>,
): CacheContext {
  const env: E["Bindings"] = c.env;
  const db = createDb(env.DB);
  return {
    db,
    env,
    getSheetsClient: async () => {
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
