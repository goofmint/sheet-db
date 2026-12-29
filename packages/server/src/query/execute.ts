import { asc, and, desc, sql, type SQL } from "drizzle-orm";
import {
  type CacheRow,
  queryCacheRows,
  queryCacheRowsWithCount,
} from "../cache/index.ts";
import type { Db } from "../db/index.ts";
import { cacheRows } from "../db/schema.ts";
import type { OrderKey, QueryParams } from "./params.ts";
import {
  type CompiledWhere,
  jsonPath,
  REAL_COLUMNS,
  sortByDistance,
} from "./where.ts";

export interface ExecuteQueryOptions {
  /**
   * 読み取れる行に絞る ACL の条件。
   * 付け忘れを型で検出できるよう、絞らない（マスターキー）ときも undefined を明示する。
   */
  aclSql: SQL | undefined;
  /** `compileWhere()` の結果。 */
  compiled: CompiledWhere;
}

export interface QueryResult {
  results: CacheRow[];
  /** `skip` / `limit` を適用する前の件数。`params.count` のときだけ返す。 */
  count?: number;
}

/**
 * `order` を ORDER BY の式にする。同順の行の並びは `queryCacheRows()` が決める。
 * SQLite の順序により、値なし、数値と真偽値、文字列の順になる。
 */
export function compileOrder(order: readonly OrderKey[]): SQL[] {
  return order.map(({ field, descending }) => {
    const direction = descending ? desc : asc;
    if (field.column !== undefined) {
      return direction(REAL_COLUMNS[field.column]);
    }
    const extract = (...path: string[]) =>
      sql`json_extract(${cacheRows.data}, ${jsonPath([...field.path, ...path])})`;
    // Date はオブジェクトなので、キーの順序に左右されないよう日時を取り出して比べる
    return direction(
      sql`CASE ${extract("__type")} WHEN 'Date' THEN ${extract("iso")} ELSE ${extract()} END`,
    );
  });
}

/**
 * キャッシュの行を検索する（設計 §4.3）。`$nearSphere` があり、`order` が空なら距離順に並べる。
 * 鮮度は確かめないため、先に `ensureSheetCache()` を呼ぶ。
 */
export async function executeQuery(
  db: Db,
  sheetName: string,
  {
    order,
    limit,
    skip,
    count: withCount,
  }: Pick<QueryParams, "order" | "limit" | "skip" | "count">,
  { aclSql, compiled }: ExecuteQueryOptions,
): Promise<QueryResult> {
  if (limit === 0 && !withCount) return { results: [] };

  const { postFilter } = compiled;
  // Parse と同じく、order の指定を距離順より優先する
  const distanceSort = order.length === 0 ? compiled.distanceSort : undefined;
  const candidates = {
    where: and(aclSql && sql`(${aclSql})`, compiled.sql),
    orderBy: compileOrder(order),
  };

  if (postFilter) {
    // SQL の結果は候補にすぎないため、件数もページングも絞り込んだ後に求める
    const rows = await queryCacheRows(db, sheetName, candidates);
    const filtered = rows.filter(postFilter);
    // 距離順は SQL で並べられないため、絞り込んだ後に並べ替える
    const matched = distanceSort
      ? sortByDistance(filtered, distanceSort)
      : filtered;
    const results = matched.slice(skip, skip + limit);
    return withCount ? { results, count: matched.length } : { results };
  }

  const page = { ...candidates, limit, offset: skip };
  if (!withCount) {
    return { results: await queryCacheRows(db, sheetName, page) };
  }
  const { rows, count } = await queryCacheRowsWithCount(db, sheetName, page);
  return { results: rows, count };
}
