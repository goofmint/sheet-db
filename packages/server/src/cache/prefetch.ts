import { and, asc, gt, lte } from "drizzle-orm";
import { cacheSheets } from "../db/schema.ts";
import { guard } from "./guard.ts";
import {
  type CacheContext,
  logRefreshFailure,
  startSheetRefresh,
} from "./read.ts";

export interface PrefetchOptions {
  /** 期限までの残りがこの秒数以下のシートを対象にする。Cron の間隔以上にする。 */
  withinSeconds?: number;
  /** 1 回に再取得を始めるシート数の上限。 */
  maxSheets?: number;
}

export interface PrefetchResult {
  /** 再取得を始めたシート。 */
  started: string[];
  /** 対象だが、再取得中、上限到達、D1 の失敗のいずれかで始めなかったシート。 */
  skipped: string[];
}

/**
 * 期限間近か期限切れのシートの再取得を、期限の早い順に始める（設計 §5.2）。
 * 取得は `ctx.waitUntil` に登録し、完了を待たない。取得の失敗は投げずにログへ残る。
 */
export async function prefetchExpiringSheets(
  ctx: CacheContext,
  { withinSeconds = 300, maxSheets = 10 }: PrefetchOptions = {},
): Promise<PrefetchResult> {
  const now = Math.floor((ctx.now?.() ?? new Date()).getTime() / 1000);
  const expiring = await guard(
    ctx.db
      .select({
        sheetName: cacheSheets.sheetName,
        fetchedAt: cacheSheets.fetchedAt,
      })
      .from(cacheSheets)
      .where(
        and(
          lte(cacheSheets.expiresAt, now + withinSeconds),
          // 0 は未取得を表す。読まれていないシートは先回りしない
          gt(cacheSheets.fetchedAt, 0),
        ),
      )
      .orderBy(asc(cacheSheets.expiresAt), asc(cacheSheets.sheetName)),
  );

  const result: PrefetchResult = { started: [], skipped: [] };
  for (const cached of expiring) {
    let started = false;
    if (result.started.length < maxSheets) {
      try {
        started = await startSheetRefresh(ctx, cached);
      } catch (error) {
        // 1 枚の失敗で残りのシートを止めない
        logRefreshFailure(error, cached.sheetName);
      }
    }
    (started ? result.started : result.skipped).push(cached.sheetName);
  }
  return result;
}
