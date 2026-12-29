import { sql } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import { cacheRows, cacheSheets } from "../db/schema.ts";
import { guard } from "./guard.ts";
import { NOT_INGESTED } from "./ingest.ts";

/**
 * 全シートのキャッシュを破棄する。スプレッドシートを切り替えたときに使う。
 *
 * `cache_sheets` の行は消さずに「未取得」へ戻し、破棄より前に始まった取得を
 * 書き込みと同じ仕組み（`last_write_at`）で古いとみなす。消すと、進行中の取得が
 * 以前のスプレッドシートの内容を保存できてしまう。
 */
export async function resetSheetCaches(
  db: Db,
  now: Date = new Date(),
): Promise<void> {
  // 同じ秒に始まった取り直しも古いとみなされるが、期限切れとして保存されるだけで済む
  const staleUntil = Math.floor(now.getTime() / 1000);
  await guard(
    db.batch([
      db.delete(cacheRows),
      db.update(cacheSheets).set({
        columns: [],
        rowCount: 0,
        fetchedAt: NOT_INGESTED,
        expiresAt: NOT_INGESTED,
        refreshStartedAt: null,
        lastWriteAt: sql`max(coalesce(${cacheSheets.lastWriteAt}, 0), ${staleUntil})`,
      }),
    ]),
  );
}
