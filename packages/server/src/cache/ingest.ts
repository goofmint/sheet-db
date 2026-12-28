import { and, eq, getTableColumns, gte, ne, or, sql } from "drizzle-orm";
import { splitAclColumns } from "../acl/convert.ts";
import type { Db } from "../db/index.ts";
import { cacheRows, cacheSheets } from "../db/schema.ts";
import type { Clock } from "../parse/index.ts";
import {
  readSheet,
  type SheetsClient,
  type SheetSnapshot,
} from "../sheets/index.ts";
import { guard } from "./guard.ts";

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

/** 未取得のシートへの書き込み時刻だけを記録した `cache_sheets` の `fetched_at`。 */
export const NOT_INGESTED = 0;

/** シート全体を取得済みか。 */
export const isIngested = ne(cacheSheets.fetchedAt, NOT_INGESTED);

const systemClock: Clock = () => new Date();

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

/** `cache_rows` に保存する 1 行分の内容。`SheetRow` をそのまま渡せる。 */
export interface CacheRowSource {
  objectId: string;
  /** シート上の行番号（1 始まり）。 */
  rowNumber: number;
  /** ACL カラムを含む行全体。 */
  values: Record<string, unknown>;
}

/**
 * シートの 1 行を `cache_rows` の行に変換する（設計 §5.1）。
 * 日時が無い行には `now` を使い、欠けた・復号できない ACL は権限なしとする。
 */
export function toCacheRowInsert(
  sheetName: string,
  { objectId, rowNumber, values }: CacheRowSource,
  now: Date,
): CacheRowInsert {
  const timestamp = (value: unknown) =>
    typeof value === "string" ? value : now.toISOString();
  const { acl, rest } = splitAclColumns(values);
  const createdAt = timestamp(rest.createdAt);
  const updatedAt = timestamp(rest.updatedAt);
  const data: Record<string, unknown> = { ...rest, createdAt, updatedAt };
  delete data.objectId;
  return {
    sheetName,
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
}

/** 読み込んだシートの全行を `cache_rows` の行に変換する。 */
export function snapshotToCacheRows(
  snapshot: SheetSnapshot,
  now: Date,
): CacheRowInsert[] {
  return snapshot.rows.map((row) =>
    toCacheRowInsert(snapshot.sheetName, row, now),
  );
}

export interface ReplaceOptions extends IngestOptions {
  /**
   * 読み込みを始めた時刻。これ以降に行単位の更新が反映されていれば、置き換えない。
   * 時刻は秒単位なので、同じ秒の更新も後とみなす。
   */
  ifNoWriteSince?: Date;
  /** シートが取得済みなら置き換えない。 */
  ifNotIngested?: boolean;
}

/** 置き換えを取り消すべき状態のシートに一致する条件。常に置き換えるなら undefined。 */
function replaceConflict(
  sheetName: string,
  { ifNoWriteSince, ifNotIngested }: ReplaceOptions,
) {
  const conflict = or(
    ifNoWriteSince &&
      gte(cacheSheets.lastWriteAt, Math.floor(ifNoWriteSince.getTime() / 1000)),
    ifNotIngested ? isIngested : undefined,
  );
  return conflict && and(eq(cacheSheets.sheetName, sheetName), conflict);
}

/**
 * シート 1 枚分のキャッシュを置き換え、再取得中の印（`refresh_started_at`）を外す。
 * 1 つのバッチ（トランザクション）で行うため、失敗すれば以前の内容がそのまま残る。
 * `ifNoWriteSince` か `ifNotIngested` の条件に反すれば何も変えず、`replaced: false` を返す。
 */
export async function replaceSheetCache(
  db: Db,
  snapshot: SheetSnapshot,
  options: ReplaceOptions,
): Promise<{ replaced: boolean }> {
  const { ttlSeconds, now = systemClock } = options;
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
  const conflict = replaceConflict(sheetName, options);
  // バッチは条件で中断できないため、競合していれば NOT NULL 制約に違反させて巻き戻す。
  // 先に SELECT で確かめる方法では、確認から置き換えまでの間の更新を見落とす
  const abortOnConflict = conflict
    ? [
        db
          .update(cacheSheets)
          .set({ fetchedAt: sql`NULL` })
          .where(conflict),
      ]
    : [];

  try {
    await guard(
      db.batch([
        db.delete(cacheRows).where(eq(cacheRows.sheetName, sheetName)),
        ...abortOnConflict,
        ...inserts,
        db
          .insert(cacheSheets)
          .values({ sheetName, ...state })
          .onConflictDoUpdate({ target: cacheSheets.sheetName, set: state }),
      ]),
    );
  } catch (error) {
    if (conflict && (await guard(db.$count(cacheSheets, conflict))) > 0) {
      return { replaced: false };
    }
    throw error;
  }
  return { replaced: true };
}

/**
 * シート全体を読み込み、キャッシュを置き換える。読み込みに失敗すればキャッシュは変更しない。
 * 読み込みを始めた後に行単位の更新が反映されていれば、置き換えずに `replaced: false` を返す。
 * 残すキャッシュが無ければ期限切れとして保存し、次の読み取りで再取得させる。
 */
export async function ingestSheet(
  client: Pick<SheetsClient, "getSheetValues">,
  db: Db,
  sheetName: string,
  { ttlSeconds, now = systemClock }: IngestOptions,
): Promise<SheetSnapshot & { replaced: boolean }> {
  // 読み込みにかかった時間だけ期限が延びないよう、開始時刻を取得時刻とする
  const startedAt = now();
  // 不正な設定値で Sheets API のクォータを消費しないよう、読み込む前に検証する
  cachePeriod(startedAt, ttlSeconds);
  const snapshot = await readSheet(client, sheetName);
  const { replaced } = await replaceSheetCache(db, snapshot, {
    ttlSeconds,
    now: () => startedAt,
    ifNoWriteSince: startedAt,
  });
  if (replaced) return { ...snapshot, replaced };
  return {
    ...snapshot,
    ...(await replaceSheetCache(db, snapshot, {
      ttlSeconds: 0,
      now: () => startedAt,
      ifNotIngested: true,
    })),
  };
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
      .where(and(eq(cacheSheets.sheetName, sheetName), isIngested))
      .get(),
  );
}
