import { BASE_COLUMNS, isAclColumn, isReservedName } from "@sheetdb/shared";
import type { cacheRows } from "../db/schema.ts";
import type { SheetRow } from "../sheets/index.ts";
import { columnsToAcl, mergeAclColumns, splitAclColumns } from "./convert.ts";

/** `keys` / `excludeKeys` の指定にかかわらず返すフィールド（Parse 準拠）。 */
const ALWAYS_SELECTED: ReadonlySet<string> = new Set([...BASE_COLUMNS, "ACL"]);

export interface ToParseObjectOptions {
  /**
   * 返すフィールド。`author.name` のような指定は、最上位の `author` 全体を返す。
   * 空配列なら、常に返すフィールドだけになる。
   */
  keys?: readonly string[] | undefined;
  /** 除くフィールド。`keys` より優先する。最上位の名前と一致するものだけが対象。 */
  excludeKeys?: readonly string[] | undefined;
  /** false なら `ACL` を返さない。既定は true。 */
  includeAcl?: boolean | undefined;
}

export interface UserToParseObjectOptions extends ToParseObjectOptions {
  /** 本人またはマスターキーへの応答か。false なら `email` と `authData` を返さない。 */
  forOwner: boolean;
}

/**
 * ACL カラムを含む行の値を、クライアントに返す Parse 形式のオブジェクトにする（設計 §4.2）。
 *
 * `_` 始まりのカラムは `keys` で指定されても返さない。対象は最上位だけで、値の中の
 * `__type` などは残す。`ACL` は ACL カラムが 1 つでもあれば付け、権限が無ければ `{}` になる。
 * シートに `ACL` という名前のカラムがあっても、その値は権限を表さないので返さない。
 *
 * `_Users` の行には `userToParseObject()` を使う。
 */
export function toParseObject(
  values: Readonly<Record<string, unknown>>,
  { keys, excludeKeys = [], includeAcl = true }: ToParseObjectOptions = {},
): Record<string, unknown> {
  const selected = keys && new Set(keys.map((key) => key.split(".", 1)[0]));
  const excluded = new Set(excludeKeys);
  const isReturned = (name: string) => {
    if (isReservedName(name) || name === "ACL") return false;
    if (ALWAYS_SELECTED.has(name)) return true;
    return !excluded.has(name) && (selected?.has(name) ?? true);
  };

  const object = Object.fromEntries(
    Object.entries(values).filter(([name]) => isReturned(name)),
  );
  if (includeAcl && Object.keys(values).some(isAclColumn)) {
    object.ACL = columnsToAcl(splitAclColumns(values).acl);
  }
  return object;
}

/**
 * `_Users` の行を Parse 形式のオブジェクトにする（設計 §2.3）。
 * `_password_hash` は誰にも返さず、`email` と `authData` は `forOwner` のときだけ返す。
 */
export function userToParseObject(
  values: Readonly<Record<string, unknown>>,
  { forOwner, ...options }: UserToParseObjectOptions,
): Record<string, unknown> {
  const object = toParseObject(values, options);
  if (!forOwner) {
    delete object.email;
    delete object.authData;
  }
  return object;
}

/** 応答に使う `cache_rows` の列。`sheetName` と `rowNumber` は不要。 */
export type CacheRowValues = Omit<
  typeof cacheRows.$inferSelect,
  "sheetName" | "rowNumber"
>;

/**
 * `cache_rows` の行を、ACL カラムを含む行の値に戻す。
 * `data` に同じ名前の値があっても、専用列を優先する。
 */
export function fromCacheRow(row: CacheRowValues): Record<string, unknown> {
  const { objectId, createdAt, updatedAt } = row;
  return mergeAclColumns(
    { ...row.data, objectId, createdAt, updatedAt },
    {
      _public_read: row.publicRead,
      _public_update: row.publicUpdate,
      _public_delete: row.publicDelete,
      _users_read: row.usersRead,
      _users_update: row.usersUpdate,
      _users_delete: row.usersDelete,
      _groups_read: row.groupsRead,
      _groups_update: row.groupsUpdate,
      _groups_delete: row.groupsDelete,
    },
  );
}

/**
 * シートから読んだ行を、ACL カラムを 9 つとも含む行の値にする。
 * 空の ACL セルは `values` に無いため、権限なしで補い、`cache_rows` からの応答と揃える。
 */
export function fromSheetRow({
  objectId,
  values,
}: Pick<SheetRow, "objectId" | "values">): Record<string, unknown> {
  const { acl, rest } = splitAclColumns(values);
  return mergeAclColumns({ ...rest, objectId }, acl);
}
