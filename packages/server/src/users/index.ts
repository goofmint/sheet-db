import { and, sql } from "drizzle-orm";
import { fromCacheRow, userToParseObject } from "../acl/index.ts";
import {
  type CacheContext,
  createCacheReader,
  ensureSheetCache,
  queryCacheRows,
} from "../cache/index.ts";
import { cacheRows } from "../db/schema.ts";

export const USERS_SHEET = "_Users";

/** `_Users` の 1 行。ACL カラムと `_password_hash` を含むため、そのまま応答に使わない。 */
export type UserValues = Record<string, unknown> & { objectId: string };

/** ユーザーの検索条件。両方を指定すると、両方に一致するユーザーだけを探す。 */
export type UserIdentifier =
  | { username: string; email?: string | undefined }
  | { username?: undefined; email: string };

/**
 * `username` か `email` が完全に一致するユーザーを返す。無ければ undefined。
 * 大文字と小文字は区別する。シート上で重複していれば、行番号の小さいほうを返す。
 * ACL は評価しない。
 */
export async function findUser(
  ctx: CacheContext,
  { username, email }: UserIdentifier,
): Promise<UserValues | undefined> {
  if (!(await ensureSheetCache(ctx, USERS_SHEET))) return undefined;
  const [row] = await queryCacheRows(ctx.db, USERS_SHEET, {
    where: and(
      username === undefined
        ? undefined
        : sql`json_extract(${cacheRows.data}, '$.username') = ${username}`,
      email === undefined
        ? undefined
        : sql`json_extract(${cacheRows.data}, '$.email') = ${email}`,
    ),
    limit: 1,
  });
  return row && { ...fromCacheRow(row), objectId: row.objectId };
}

/** `objectId` のユーザーを返す。無ければ undefined。ACL は評価しない。 */
export async function getUser(
  ctx: CacheContext,
  objectId: string,
): Promise<UserValues | undefined> {
  const row = await createCacheReader(ctx).getObject(USERS_SHEET, objectId);
  return row && { ...fromCacheRow(row), objectId };
}

/** 本人に返すユーザーの JSON を、セッショントークンを付けて作る。 */
export function userWithSessionToken(
  values: Readonly<UserValues>,
  sessionToken: string,
): Record<string, unknown> {
  // シートに同じ名前のカラムがあっても、発行したトークンを優先する
  return { ...userToParseObject(values, { forOwner: true }), sessionToken };
}
