import {
  PARSE_ERROR_CODES,
  type ResolvedConfig,
  STORAGE_PROVIDERS,
} from "@sheetdb/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { fromCacheRow } from "../acl/index.ts";
import {
  type CacheContext,
  type CacheRow,
  deleteCacheRow,
  ensureSheetCache,
  queryCacheRows,
} from "../cache/index.ts";
import { cacheRows } from "../db/schema.ts";
import { getSheetWriter } from "../do/index.ts";
import type { Bindings } from "../env.ts";
import { fileDeleteError, ParseError } from "../errors/index.ts";
import { logError } from "../log/index.ts";
import { isHashedFileName } from "../storage/index.ts";
import { getFileStorage } from "./storage.ts";
import { FILES_SHEET } from "./upload.ts";

/** 保存先の特定に使うカラム。シートを直接編集すると、不正な値になりうる。 */
const locationSchema = z.object({
  provider: z.enum(STORAGE_PROVIDERS),
  storageKey: z.string().refine(isHashedFileName),
});

/**
 * ハッシュ名が `name` のファイルを、ストレージと `_Files` から削除する（設計 §7）。
 * 権限は呼び出し側で確かめておくこと。
 * ファイルが無いか、どちらかの削除に失敗すれば 153 を投げる。
 */
export async function deleteFile(
  ctx: CacheContext,
  env: Bindings,
  config: ResolvedConfig,
  name: string,
): Promise<void> {
  const row = await findFile(ctx, name);
  if (!row) throw fileDeleteError("File not found.");
  const location = locationSchema.safeParse(fromCacheRow(row));
  if (!location.success) throw fileDeleteError("Invalid file record.");
  const { provider, storageKey } = location.data;

  // 設定の誤りでファイルだけが消えないよう、削除の前に準備を済ませる。
  // 保存先の設定は、アップロードの後に変わっている場合がある
  const storage = getFileStorage(
    { ...config, storage_provider: provider },
    env,
  );
  const writer = await getSheetWriter(env);

  try {
    // 行を先に消すと、ここで失敗したファイルを再送で消せなくなる
    await storage.delete(storageKey);
    await writer.deleteRow(FILES_SHEET, row.objectId);
  } catch (error) {
    if (
      error instanceof ParseError &&
      error.code === PARSE_ERROR_CODES.ObjectNotFound
    ) {
      // シートの行は既に無く、キャッシュにだけ残っていた
      await deleteCacheRow(ctx.db, FILES_SHEET, row.objectId);
      return;
    }
    logError("file_delete_failed", error);
    throw fileDeleteError();
  }
}

async function findFile(
  ctx: CacheContext,
  name: string,
): Promise<CacheRow | undefined> {
  if (!(await ensureSheetCache(ctx, FILES_SHEET))) return undefined;
  const [row] = await queryCacheRows(ctx.db, FILES_SHEET, {
    where: sql`json_extract(${cacheRows.data}, '$.name') = ${name}`,
    limit: 1,
  });
  return row;
}
