import { asc, eq, gt } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import { cacheRows, cacheSheets } from "../db/schema.ts";
import { guard } from "./guard.ts";
import {
  type CacheContext,
  ensureSheetCache,
  logRefreshFailure,
  REFRESH_TIMEOUT_SECONDS,
} from "./read.ts";

export interface SheetCacheStatus {
  sheetName: string;
  fetchedAt: Date;
  expiresAt: Date;
  /** シートの最終行番号（1〜2 行目と空欄行を含む）。 */
  rowCount: number;
  /** 再取得中か。開始から `REFRESH_TIMEOUT_SECONDS` を過ぎたものは中断とみなす。 */
  refreshing: boolean;
}

/** キャッシュ済みのシートの状態を、期限切れも含めて名前順に返す。 */
export async function listSheetCacheStatus(
  db: Db,
  now: Date = new Date(),
): Promise<SheetCacheStatus[]> {
  const sheets = await guard(
    db
      .select()
      .from(cacheSheets)
      // 0 は未取得を表す
      .where(gt(cacheSheets.fetchedAt, 0))
      .orderBy(asc(cacheSheets.sheetName)),
  );
  const abandonedAt =
    Math.floor(now.getTime() / 1000) - REFRESH_TIMEOUT_SECONDS;
  return sheets.map(
    ({ sheetName, fetchedAt, expiresAt, rowCount, refreshStartedAt }) => ({
      sheetName,
      fetchedAt: new Date(fetchedAt * 1000),
      expiresAt: new Date(expiresAt * 1000),
      rowCount,
      refreshing: refreshStartedAt !== null && refreshStartedAt > abandonedAt,
    }),
  );
}

/**
 * キャッシュを破棄し、破棄したシート名を名前順に返す。`sheetName` を省略すれば全シートが対象になる。
 * 1 つのバッチで行うため、行だけが残ることは無い。
 */
export async function invalidateSheetCache(
  db: Db,
  sheetName?: string,
): Promise<string[]> {
  const all = sheetName === undefined;
  const [, dropped] = await guard(
    db.batch([
      db
        .delete(cacheRows)
        .where(all ? undefined : eq(cacheRows.sheetName, sheetName)),
      db
        .delete(cacheSheets)
        .where(all ? undefined : eq(cacheSheets.sheetName, sheetName))
        .returning({
          sheetName: cacheSheets.sheetName,
          fetchedAt: cacheSheets.fetchedAt,
        }),
    ]),
  );
  return dropped
    .filter(({ fetchedAt }) => fetchedAt > 0)
    .map((sheet) => sheet.sheetName)
    .sort();
}

/**
 * シートを順に取り込む。`waitUntil` に渡すため、失敗しても投げずに次へ進む。
 * Sheets API のクォータを一度に消費しないよう、並行させない。
 */
export async function warmSheetCaches(
  ctx: CacheContext,
  sheetNames: readonly string[],
): Promise<void> {
  for (const sheetName of sheetNames) {
    try {
      await ensureSheetCache(ctx, sheetName);
    } catch (error) {
      logRefreshFailure(error);
    }
  }
}
