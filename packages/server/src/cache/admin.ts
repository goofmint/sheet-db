import { and, asc, eq, sql } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import { cacheRows, cacheSheets } from "../db/schema.ts";
import { guard } from "./guard.ts";
import { isIngested, NOT_INGESTED } from "./ingest.ts";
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
      .where(isIngested)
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
 *
 * `cache_sheets` の行は消さずに「未取得」へ戻す。消すと `last_write_at` も失われ、
 * 進行中の取得が書き込み前の内容を保存できてしまうため。
 */
export async function invalidateSheetCache(
  db: Db,
  sheetName?: string,
  now: Date = new Date(),
): Promise<string[]> {
  const all = sheetName === undefined;
  // 破棄より前に始まった取得を、行の更新と同じ仕組みで古いとみなす。
  // 同じ秒に始まる取り直しまで古いとみなさないよう、1 秒前とする
  const staleUntil = Math.floor(now.getTime() / 1000) - 1;
  const [, , dropped] = await guard(
    db.batch([
      db
        .delete(cacheRows)
        .where(all ? undefined : eq(cacheRows.sheetName, sheetName)),
      // 続けて破棄した場合にも効くよう、未取得のシートも対象にする
      db
        .update(cacheSheets)
        .set({
          lastWriteAt: sql`max(coalesce(${cacheSheets.lastWriteAt}, 0), ${staleUntil})`,
        })
        .where(all ? undefined : eq(cacheSheets.sheetName, sheetName)),
      db
        .update(cacheSheets)
        .set({
          columns: [],
          rowCount: 0,
          fetchedAt: NOT_INGESTED,
          expiresAt: NOT_INGESTED,
          refreshStartedAt: null,
        })
        .where(
          and(
            isIngested,
            all ? undefined : eq(cacheSheets.sheetName, sheetName),
          ),
        )
        .returning({ sheetName: cacheSheets.sheetName }),
    ]),
  );
  return dropped.map((sheet) => sheet.sheetName).sort();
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
    // 期限切れのキャッシュがあれば再取得が登録されるだけなので、その完了も待つ
    const pending: Promise<unknown>[] = [];
    const waitUntil = (promise: Promise<unknown>) => void pending.push(promise);
    try {
      await ensureSheetCache({ ...ctx, waitUntil }, sheetName);
      await Promise.all(pending);
    } catch (error) {
      logRefreshFailure(error, sheetName);
    }
  }
}
