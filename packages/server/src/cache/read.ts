import {
  and,
  asc,
  count,
  eq,
  isNull,
  lte,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { type ConfigEnv, getConfig } from "../config/index.ts";
import type { Db } from "../db/index.ts";
import { cacheRows, cacheSheets } from "../db/schema.ts";
import type { Clock } from "../parse/index.ts";
import { SheetsApiError, type SheetsClient } from "../sheets/index.ts";
import { CacheStoreError } from "./errors.ts";
import { guard } from "./guard.ts";
import {
  type CachedSheet,
  dropSheetCache,
  getCachedSheet,
  ingestSheet,
} from "./ingest.ts";

export type CacheRow = typeof cacheRows.$inferSelect;

/**
 * 再取得を始めてから、別の要求が始め直せるようになるまでの秒数。
 * `waitUntil` の処理は応答後 30 秒ほどで打ち切られるため、実行中のものとは重ならない。
 */
export const REFRESH_TIMEOUT_SECONDS = 120;

/** キャッシュの取得に使う Sheets クライアントの機能。 */
export type CacheSheetsClient = Pick<
  SheetsClient,
  "getSheetValues" | "getSpreadsheetMeta"
>;

export interface CacheContext {
  db: Db;
  env: ConfigEnv;
  /** シートを読むときだけ呼ぶ。有効なキャッシュがあれば呼ばない。 */
  getSheetsClient: () => CacheSheetsClient | Promise<CacheSheetsClient>;
  /** 応答後も続ける処理を登録する。`(p) => c.executionCtx.waitUntil(p)` を渡す。 */
  waitUntil: (promise: Promise<unknown>) => void;
  /** 現在時刻。テスト用。 */
  now?: Clock;
}

export interface EnsuredSheet {
  cached: CachedSheet;
  /** 期限内か。false なら期限切れの内容を返している。 */
  fresh: boolean;
  /** この呼び出しがバックグラウンドの再取得を始めたか。 */
  refreshing: boolean;
}

export interface CacheRowQuery {
  /** `cacheRows` のカラムに対する条件。シートの絞り込みは自動で加わる。 */
  where?: SQL | undefined;
  /** 並び順。同順の行と、省略時の全行は行番号順になる。 */
  orderBy?: SQL[] | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
}

const currentDate = ({ now }: CacheContext) => now?.() ?? new Date();
const toSeconds = (date: Date) => Math.floor(date.getTime() / 1000);
const isFresh = (ctx: CacheContext, { expiresAt }: CachedSheet) =>
  toSeconds(currentDate(ctx)) < expiresAt;

/**
 * 再取得の権利を取り、開始時刻（Unix 秒）を返す。取れなければ undefined。
 * 他の要求が再取得中か、`cached` を読んだ後に再取得が済んでいれば取れない。
 */
export async function markRefreshStarted(
  db: Db,
  { sheetName, fetchedAt }: Pick<CachedSheet, "sheetName" | "fetchedAt">,
  now: Date = new Date(),
): Promise<number | undefined> {
  const startedAt = toSeconds(now);
  const claimed = await guard(
    db
      .update(cacheSheets)
      .set({ refreshStartedAt: startedAt })
      .where(
        and(
          eq(cacheSheets.sheetName, sheetName),
          eq(cacheSheets.fetchedAt, fetchedAt),
          or(
            isNull(cacheSheets.refreshStartedAt),
            lte(
              cacheSheets.refreshStartedAt,
              startedAt - REFRESH_TIMEOUT_SECONDS,
            ),
          ),
        ),
      )
      .returning({ sheetName: cacheSheets.sheetName }),
  );
  return claimed.length > 0 ? startedAt : undefined;
}

/** 再取得の権利を手放す。`startedAt` が自分の取った時刻と違えば何もしない。 */
export async function clearRefreshStarted(
  db: Db,
  sheetName: string,
  startedAt: number,
): Promise<void> {
  await guard(
    db
      .update(cacheSheets)
      .set({ refreshStartedAt: null })
      .where(
        and(
          eq(cacheSheets.sheetName, sheetName),
          eq(cacheSheets.refreshStartedAt, startedAt),
        ),
      ),
  );
}

/** `superseded` は、読み込み中に行が更新されたため、取り込みを見送ったことを表す。 */
type IngestResult = "ingested" | "superseded" | "missing";

/** スプレッドシートにあれば、シートを取り込む。 */
async function ingestIfExists(
  ctx: CacheContext,
  sheetName: string,
): Promise<IngestResult> {
  const { db, env } = ctx;
  const ttlSeconds = await getConfig(db, env, "cache_ttl_seconds");
  const client = await ctx.getSheetsClient();
  try {
    const { replaced } = await ingestSheet(client, db, sheetName, {
      ttlSeconds,
      now: () => currentDate(ctx),
    });
    return replaced ? "ingested" : "superseded";
  } catch (error) {
    // シートが無い場合も 400 になるため、他の誤りと区別する
    if (
      error instanceof SheetsApiError &&
      error.reason === "invalid_request" &&
      !(await client.getSpreadsheetMeta()).sheets.some(
        ({ title }) => title === sheetName,
      )
    ) {
      return "missing";
    }
    throw error;
  }
}

/** 再取得の失敗を記録する。メッセージはシートの内容を含みうるため、種類だけを残す。 */
export function logRefreshFailure(error: unknown): void {
  const kind =
    error instanceof SheetsApiError
      ? `${error.name}: ${error.reason}`
      : error instanceof Error
        ? error.name
        : "unknown";
  console.error(`キャッシュの再取得に失敗しました (${kind})`);
}

/** `waitUntil` に渡す再取得。失敗しても投げず、印を残して間隔を空ける。 */
async function refresh(
  ctx: CacheContext,
  sheetName: string,
  startedAt: number,
): Promise<void> {
  try {
    const result = await ingestIfExists(ctx, sheetName);
    if (result === "missing") {
      await dropSheetCache(ctx.db, sheetName);
    } else if (result === "superseded") {
      // 失敗ではないので、間隔を空けずに次の読み取りで再取得する
      await clearRefreshStarted(ctx.db, sheetName, startedAt);
    }
  } catch (error) {
    logRefreshFailure(error);
  }
}

/**
 * 期限に関係なく、バックグラウンドの再取得を始める。
 * 他の要求が再取得中なら始めずに false を返す。
 */
export async function startSheetRefresh(
  ctx: CacheContext,
  cached: Pick<CachedSheet, "sheetName" | "fetchedAt">,
): Promise<boolean> {
  const startedAt = await markRefreshStarted(ctx.db, cached, currentDate(ctx));
  if (startedAt === undefined) return false;
  ctx.waitUntil(refresh(ctx, cached.sheetName, startedAt));
  return true;
}

/**
 * シートのキャッシュを読める状態にする（設計 §5.2）。
 * 無ければ取得を待ち、期限切れなら再取得を始めるだけで待たない。
 * スプレッドシートに無いシートなら undefined。
 */
export async function ensureSheetCache(
  ctx: CacheContext,
  sheetName: string,
): Promise<EnsuredSheet | undefined> {
  const cached = await getCachedSheet(ctx.db, sheetName);
  if (cached) {
    const fresh = isFresh(ctx, cached);
    let refreshing = false;
    if (!fresh) {
      try {
        refreshing = await startSheetRefresh(ctx, cached);
      } catch (error) {
        // 再取得を始められなくても、読めた内容は返す
        logRefreshFailure(error);
      }
    }
    return { cached, fresh, refreshing };
  }

  // 見送られた場合も、同時に取得した別の要求のキャッシュがある
  if ((await ingestIfExists(ctx, sheetName)) === "missing") return undefined;
  const ingested = await getCachedSheet(ctx.db, sheetName);
  // 取り込んだ直後に別の要求が削除した
  if (!ingested) throw new CacheStoreError();
  // 取得中に書き込みがあれば、期限切れとして保存されている
  return {
    cached: ingested,
    fresh: isFresh(ctx, ingested),
    refreshing: false,
  };
}

// 生の SQL に OR があっても他のシートに及ばないよう、括弧で囲む
const inSheet = (sheetName: string, where: SQL | undefined) =>
  and(eq(cacheRows.sheetName, sheetName), where && sql`(${where})`);

function selectRows(
  db: Db,
  sheetName: string,
  { where, orderBy = [], limit, offset }: CacheRowQuery = {},
) {
  return (
    db
      .select()
      .from(cacheRows)
      .where(inSheet(sheetName, where))
      .orderBy(...orderBy, asc(cacheRows.rowNumber))
      // SQLite の OFFSET は LIMIT が無いと構文エラーになる
      .limit(limit ?? Number.MAX_SAFE_INTEGER)
      .offset(offset ?? 0)
  );
}

/** キャッシュの行を検索する。鮮度は確かめないため、先に `ensureSheetCache()` を呼ぶ。 */
export async function queryCacheRows(
  db: Db,
  sheetName: string,
  query?: CacheRowQuery,
): Promise<CacheRow[]> {
  return guard(selectRows(db, sheetName, query));
}

/**
 * `queryCacheRows()` の結果に、`limit` / `offset` を適用する前の件数を付けて返す。
 * 間に再取得が済んでも食い違わないよう、同じトランザクションで読む。
 */
export async function queryCacheRowsWithCount(
  db: Db,
  sheetName: string,
  query: CacheRowQuery = {},
): Promise<{ rows: CacheRow[]; count: number }> {
  const [rows, counted] = await guard(
    db.batch([
      selectRows(db, sheetName, query),
      db
        .select({ count: count() })
        .from(cacheRows)
        .where(inSheet(sheetName, query.where)),
    ]),
  );
  return { rows, count: counted[0]?.count ?? 0 };
}

/** シートの全行を行番号順に返す。 */
export function getSheetRowsFromCache(
  db: Db,
  sheetName: string,
): Promise<CacheRow[]> {
  return queryCacheRows(db, sheetName);
}

/**
 * 行の `data` の文字数を objectId ごとに返す。無い行は含めない。
 * 大きい行をまとめて読む前に、読む量を見積もるために使う。
 */
export async function getCacheRowSizes(
  db: Db,
  sheetName: string,
  objectIds: readonly string[],
): Promise<Map<string, number>> {
  // バインド変数の上限に触れないよう、1 つの JSON 配列で渡す
  const ids = JSON.stringify(objectIds);
  const rows = await guard(
    db
      .select({
        objectId: cacheRows.objectId,
        size: sql<number>`length(${cacheRows.data})`,
      })
      .from(cacheRows)
      .where(
        inSheet(
          sheetName,
          sql`${cacheRows.objectId} IN (SELECT value FROM json_each(${ids}))`,
        ),
      ),
  );
  return new Map(rows.map(({ objectId, size }) => [objectId, size]));
}

/** 行を 1 件返す。無ければ undefined。 */
export async function getCacheRow(
  db: Db,
  sheetName: string,
  objectId: string,
): Promise<CacheRow | undefined> {
  const [row] = await queryCacheRows(db, sheetName, {
    where: eq(cacheRows.objectId, objectId),
    limit: 1,
  });
  return row;
}

export interface CacheReader {
  /** カラム名と全行を返す。シートが無ければ undefined。 */
  getSheet(
    sheetName: string,
  ): Promise<{ columns: string[]; rows: CacheRow[] } | undefined>;
  /** 行を 1 件返す。シートか行が無ければ undefined。 */
  getObject(sheetName: string, objectId: string): Promise<CacheRow | undefined>;
}

/** キャッシュの用意と読み取りをまとめる。リクエストごとに作る。ACL は評価しない。 */
export function createCacheReader(ctx: CacheContext): CacheReader {
  return {
    async getSheet(sheetName) {
      if (!(await ensureSheetCache(ctx, sheetName))) return undefined;
      // 間に再取得が済んでもカラム名と行が食い違わないよう、同じトランザクションで読む
      const [[state], rows] = await guard(
        ctx.db.batch([
          ctx.db
            .select({ columns: cacheSheets.columns })
            .from(cacheSheets)
            .where(eq(cacheSheets.sheetName, sheetName)),
          selectRows(ctx.db, sheetName),
        ]),
      );
      // 用意した直後に別の要求が削除した。空のシートと取り違えないようエラーにする
      if (!state) throw new CacheStoreError();
      return { columns: state.columns, rows };
    },
    async getObject(sheetName, objectId) {
      if (!(await ensureSheetCache(ctx, sheetName))) return undefined;
      return getCacheRow(ctx.db, sheetName, objectId);
    },
  };
}
