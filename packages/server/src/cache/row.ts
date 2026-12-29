import {
  and,
  eq,
  exists,
  getTableColumns,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type { Db } from "../db/index.ts";
import { cacheRows, cacheSheets } from "../db/schema.ts";
import { guard } from "./guard.ts";
import {
  type CacheRowInsert,
  type CacheRowSource,
  isIngested,
  NOT_INGESTED,
  toCacheRowInsert,
} from "./ingest.ts";

export interface CacheWriteOptions {
  /** 現在時刻。シートへの書き込みが終わった後の時刻を渡す。 */
  now?: Date | undefined;
  /** 書き込み後の見出し。省略すればキャッシュのカラム名を変えない。 */
  columns?: string[] | undefined;
  /** 書き込み後の最終行番号。省略すれば、書いた行がそれより下にあるときだけ広げる。 */
  rowCount?: number | undefined;
}

export interface CacheWriteResult {
  /** シートが未取得なら false。行は保存せず、次の読み取りがシート全体を取得する。 */
  applied: boolean;
}

/** シートに反映済みの 1 行分の変更。`SheetWriter`（設計 §5.3）の結果をそのまま渡せる。 */
export interface WriteResult extends CacheRowSource {
  operation: "create" | "update" | "delete";
  sheetName: string;
  columns?: string[] | undefined;
  rowCount?: number | undefined;
}

/**
 * 作成・更新した行をキャッシュに反映する。`row.values` には、変更したカラムだけでなく行全体を渡す。
 * シートへの書き込みが成功した後に、同じシートの次の書き込みより前に呼ぶ。
 */
export async function upsertCacheRow(
  db: Db,
  sheetName: string,
  row: CacheRowSource,
  { now = new Date(), columns, rowCount }: CacheWriteOptions = {},
): Promise<CacheWriteResult> {
  const insert = toCacheRowInsert(sheetName, row, now);
  const [, touched] = await guard(
    db.batch([
      insertIfCached(db, insert).onConflictDoUpdate({
        target: [cacheRows.sheetName, cacheRows.objectId],
        set: insert,
      }),
      touchSheetCache(db, sheetName, now, {
        columns,
        rowCount:
          rowCount ?? sql`max(${cacheSheets.rowCount}, ${row.rowNumber})`,
      }),
    ]),
  );
  return toResult(touched);
}

/** 削除した行をキャッシュから除く。行が無くてもエラーにしない。呼ぶ時機は `upsertCacheRow` と同じ。 */
export async function deleteCacheRow(
  db: Db,
  sheetName: string,
  objectId: string,
  { now = new Date(), columns, rowCount }: CacheWriteOptions = {},
): Promise<CacheWriteResult> {
  const [, touched] = await guard(
    db.batch([
      db
        .delete(cacheRows)
        .where(
          and(
            eq(cacheRows.sheetName, sheetName),
            eq(cacheRows.objectId, objectId),
          ),
        ),
      touchSheetCache(db, sheetName, now, { columns, rowCount }),
    ]),
  );
  return toResult(touched);
}

/**
 * 書き込んだ値がキャッシュに反映されていることを確実にする。反映の失敗は書き込みの
 * 失敗にならないため、古い値を使われては困る書き込みの後に呼ぶ。
 * `expected` と異なる行はキャッシュから除き、次の読み取りでシートを再取得させる。
 * 書き込み時刻は常に記録し、書き込みの前に始まった再取得が古い内容を戻すのを防ぐ。
 */
export async function ensureCachedValues(
  db: Db,
  sheetName: string,
  objectId: string,
  expected: Readonly<Record<string, string | boolean>>,
  { now = new Date() }: Pick<CacheWriteOptions, "now"> = {},
): Promise<void> {
  const target = and(
    eq(cacheRows.sheetName, sheetName),
    eq(cacheRows.objectId, objectId),
  );
  const differs = Object.entries(expected).map(
    ([column, value]) =>
      sql`json_extract(${cacheRows.data}, ${`$.${JSON.stringify(column)}`}) IS NOT json_extract(${JSON.stringify(value)}, '$')`,
  );
  await guard(
    db.batch([
      db.delete(cacheRows).where(and(target, or(...differs))),
      touchSheetCache(db, sheetName, now, {
        expiresAt: sql`CASE WHEN ${exists(db.select().from(cacheRows).where(target))} THEN ${cacheSheets.expiresAt} ELSE 0 END`,
      }),
    ]),
  );
}

/** シートへの書き込み結果を、操作に応じてキャッシュに反映する。 */
export function applyWriteToCache(
  db: Db,
  write: WriteResult,
  { now }: Pick<CacheWriteOptions, "now"> = {},
): Promise<CacheWriteResult> {
  const { operation, sheetName, columns, rowCount } = write;
  const options = { now, columns, rowCount };
  return operation === "delete"
    ? deleteCacheRow(db, sheetName, write.objectId, options)
    : upsertCacheRow(db, sheetName, write, options);
}

/**
 * シートが取得済みのときだけ行を挿入する文を作る。
 * 未取得のシートに行だけを入れると、一部の行しか無いキャッシュになる。
 */
function insertIfCached(db: Db, row: CacheRowInsert) {
  const values = Object.fromEntries(
    Object.entries(getTableColumns(cacheRows)).map(([key, column]) => [
      key,
      sql`${sql.param(row[key as keyof CacheRowInsert], column)}`.as(
        column.name,
      ),
    ]),
  );
  return db.insert(cacheRows).select(
    db
      .select(values)
      .from(cacheSheets)
      .where(
        and(eq(cacheSheets.sheetName, row.sheetName), isIngested),
      ) as never,
  );
}

/**
 * 書き込みの時刻を記録し、進行中の取得が古い内容で置き換えないようにする。
 * 未取得のシートには、時刻だけを持つ「未取得」の状態を作る（`isIngested` を参照）。
 */
function touchSheetCache(
  db: Db,
  sheetName: string,
  now: Date,
  changes: {
    columns?: string[] | undefined;
    rowCount?: number | SQL | undefined;
    expiresAt?: SQL;
  },
) {
  const lastWriteAt = Math.floor(now.getTime() / 1000);
  return db
    .insert(cacheSheets)
    .values({
      sheetName,
      columns: [],
      rowCount: 0,
      fetchedAt: NOT_INGESTED,
      expiresAt: NOT_INGESTED,
      lastWriteAt,
    })
    .onConflictDoUpdate({
      target: cacheSheets.sheetName,
      set: {
        ...changes,
        // 並行する更新が前後して確定しても、時刻を後退させない
        lastWriteAt: sql`max(coalesce(${cacheSheets.lastWriteAt}, 0), ${lastWriteAt})`,
      },
    })
    .returning({ fetchedAt: cacheSheets.fetchedAt });
}

const toResult = ([state]: { fetchedAt: number }[]): CacheWriteResult => ({
  applied: state !== undefined && state.fetchedAt !== NOT_INGESTED,
});
