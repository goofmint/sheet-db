import { eq, getTableColumns } from "drizzle-orm";
import { splitAclColumns } from "../acl/index.ts";
import type { Db } from "../db/index.ts";
import { cacheRows, cacheSheets } from "../db/schema.ts";
import type { Clock } from "../parse/index.ts";
import {
  readSheet,
  type SheetsClient,
  type SheetSnapshot,
} from "../sheets/index.ts";
import { CacheStoreError } from "./errors.ts";

export type CacheRowInsert = Required<typeof cacheRows.$inferInsert>;
export type CachedSheet = typeof cacheSheets.$inferSelect;

export interface IngestOptions {
  /** 有効期間（秒）。設定 `cache_ttl_seconds` の値を渡す。 */
  ttlSeconds: number;
  /** 現在時刻。テスト用。 */
  now?: Clock;
}

/** D1 の 1 文あたりのバインド変数の上限。バッチ内でも文ごとに適用される。 */
const MAX_BOUND_PARAMS = 100;

/** 1 つの INSERT に入れる行数。各行は全カラムをバインドする。 */
const ROWS_PER_INSERT = Math.floor(
  MAX_BOUND_PARAMS / Object.keys(getTableColumns(cacheRows)).length,
);

const systemClock: Clock = () => new Date();

/** D1 の失敗を、シートの内容を含まない例外に置き換える。 */
async function guard<T>(operation: PromiseLike<T>): Promise<T> {
  try {
    return await operation;
  } catch {
    throw new CacheStoreError();
  }
}

/** 取得時刻と期限を Unix 秒で返す。有効期間が不正なら RangeError。 */
function cachePeriod(fetchedDate: Date, ttlSeconds: number) {
  const fetchedAt = Math.floor(fetchedDate.getTime() / 1000);
  const expiresAt = fetchedAt + ttlSeconds;
  if (
    !Number.isSafeInteger(ttlSeconds) ||
    ttlSeconds < 0 ||
    !Number.isSafeInteger(expiresAt)
  ) {
    throw new RangeError("キャッシュの有効期間が許容範囲外です");
  }
  return { fetchedAt, expiresAt };
}

/**
 * 読み込んだシートを `cache_rows` の行に変換する（設計 §5.1）。
 * 日時が無い行には `now` を使い、欠けた・復号できない ACL は権限なしとする。
 */
export function snapshotToCacheRows(
  snapshot: SheetSnapshot,
  now: Date,
): CacheRowInsert[] {
  const fallback = now.toISOString();
  const timestamp = (value: unknown) =>
    typeof value === "string" ? value : fallback;

  return snapshot.rows.map(({ rowNumber, objectId, values }) => {
    const { acl, rest } = splitAclColumns(values);
    const createdAt = timestamp(rest.createdAt);
    const updatedAt = timestamp(rest.updatedAt);
    const data: Record<string, unknown> = { ...rest, createdAt, updatedAt };
    delete data.objectId;
    return {
      sheetName: snapshot.sheetName,
      objectId,
      rowNumber,
      data,
      publicRead: acl._public_read,
      publicUpdate: acl._public_update,
      publicDelete: acl._public_delete,
      usersRead: acl._users_read,
      usersUpdate: acl._users_update,
      usersDelete: acl._users_delete,
      groupsRead: acl._groups_read,
      groupsUpdate: acl._groups_update,
      groupsDelete: acl._groups_delete,
      createdAt,
      updatedAt,
    };
  });
}

/**
 * シート 1 枚分のキャッシュを置き換え、再取得中の印（`refresh_started_at`）を外す。
 * 1 つのバッチ（トランザクション）で行うため、失敗すれば以前の内容がそのまま残る。
 */
export async function replaceSheetCache(
  db: Db,
  snapshot: SheetSnapshot,
  { ttlSeconds, now = systemClock }: IngestOptions,
): Promise<void> {
  const fetchedDate = now();
  const { fetchedAt, expiresAt } = cachePeriod(fetchedDate, ttlSeconds);

  const { sheetName, columns, rowCount } = snapshot;
  const rows = snapshotToCacheRows(snapshot, fetchedDate);
  const inserts = [];
  for (let i = 0; i < rows.length; i += ROWS_PER_INSERT) {
    inserts.push(
      db.insert(cacheRows).values(rows.slice(i, i + ROWS_PER_INSERT)),
    );
  }
  const state = {
    columns,
    rowCount,
    fetchedAt,
    expiresAt,
    refreshStartedAt: null,
  };

  await guard(
    db.batch([
      db.delete(cacheRows).where(eq(cacheRows.sheetName, sheetName)),
      ...inserts,
      db
        .insert(cacheSheets)
        .values({ sheetName, ...state })
        .onConflictDoUpdate({ target: cacheSheets.sheetName, set: state }),
    ]),
  );
}

/**
 * シート全体を読み込み、キャッシュを置き換える。読み込みに失敗すればキャッシュは変更しない。
 *
 * 読み込み中に行われた書き込みとの調整はしない。古い内容で上書きしないよう、呼び出し側で制御する。
 */
export async function ingestSheet(
  client: Pick<SheetsClient, "getSheetValues">,
  db: Db,
  sheetName: string,
  { ttlSeconds, now = systemClock }: IngestOptions,
): Promise<SheetSnapshot> {
  // 読み込みにかかった時間だけ期限が延びないよう、開始時刻を取得時刻とする
  const startedAt = now();
  // 不正な設定値で Sheets API のクォータを消費しないよう、読み込む前に検証する
  cachePeriod(startedAt, ttlSeconds);
  const snapshot = await readSheet(client, sheetName);
  await replaceSheetCache(db, snapshot, { ttlSeconds, now: () => startedAt });
  return snapshot;
}

/** シート 1 枚分のキャッシュを、行も状態もまとめて削除する。無ければ何もしない。 */
export async function dropSheetCache(db: Db, sheetName: string): Promise<void> {
  await guard(
    db.batch([
      db.delete(cacheRows).where(eq(cacheRows.sheetName, sheetName)),
      db.delete(cacheSheets).where(eq(cacheSheets.sheetName, sheetName)),
    ]),
  );
}

/** シートのキャッシュ状態を返す。期限切れでも返し、未取得なら undefined。 */
export async function getCachedSheet(
  db: Db,
  sheetName: string,
): Promise<CachedSheet | undefined> {
  return guard(
    db
      .select()
      .from(cacheSheets)
      .where(eq(cacheSheets.sheetName, sheetName))
      .get(),
  );
}
