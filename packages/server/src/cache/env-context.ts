import { ConfigError, getConfig } from "../config/index.ts";
import { createDb, type Db } from "../db/index.ts";
import type { Bindings } from "../env.ts";
import { getGoogleTokenProviderFromEnv } from "../google/index.ts";
import { createSheetsClient, type SheetsClient } from "../sheets/index.ts";
import type { CacheContext } from "./read.ts";

/** 設定中のスプレッドシートを読み書きするクライアントを作る。未設定なら ConfigError。 */
export async function sheetsClientFromEnv(
  db: Db,
  env: Bindings,
): Promise<SheetsClient> {
  const spreadsheetId = await getConfig(db, env, "spreadsheet_id");
  if (spreadsheetId === undefined) {
    throw new ConfigError("設定 spreadsheet_id が設定されていません");
  }
  return createSheetsClient({
    spreadsheetId,
    tokenProvider: await getGoogleTokenProviderFromEnv(db, env),
  });
}

/**
 * Hono のコンテキストが無い処理（Cron など）で使う CacheContext を作る。起動ごとに作ること。
 * Google の設定はシートを読むときに初めて参照し、未設定なら ConfigError になる。
 */
export function cacheContextFromEnv(
  env: Bindings,
  waitUntil: CacheContext["waitUntil"],
): CacheContext {
  const db = createDb(env.DB);
  // 複数のシートを並行して更新しても、設定の読み出しとトークンの取得を 1 回で済ませる
  let client: Promise<SheetsClient> | undefined;
  return {
    db,
    env,
    getSheetsClient: () => (client ??= sheetsClientFromEnv(db, env)),
    waitUntil,
  };
}
