import { isReservedName } from "./names.ts";

/** ACL の主体。 */
export const ACL_SUBJECTS = ["public", "users", "groups"] as const;
export type AclSubject = (typeof ACL_SUBJECTS)[number];

/** ACL の操作。 */
export const ACL_OPERATIONS = ["read", "update", "delete"] as const;
export type AclOperation = (typeof ACL_OPERATIONS)[number];

/** 行単位 ACL を保持する 9 カラム（設計 §2.1）。名前は `_<主体>_<操作>`。 */
export const ACL_COLUMNS = [
  "_public_read",
  "_public_update",
  "_public_delete",
  "_users_read",
  "_users_update",
  "_users_delete",
  "_groups_read",
  "_groups_update",
  "_groups_delete",
] as const;
export type AclColumn = (typeof ACL_COLUMNS)[number];

/** 全シート共通のカラムのうち、`_` で始まらないもの。 */
export const BASE_COLUMNS = ["objectId", "createdAt", "updatedAt"] as const;
export type BaseColumn = (typeof BASE_COLUMNS)[number];

/** 全シートに自動生成する予約カラム（設計 §2.1）。並びはシート作成時の列順。 */
export const RESERVED_COLUMNS = [...BASE_COLUMNS, ...ACL_COLUMNS] as const;
export type ReservedColumn = (typeof RESERVED_COLUMNS)[number];

/** 主体と操作から ACL カラム名を組み立てる。 */
export function aclColumn<S extends AclSubject, O extends AclOperation>(
  subject: S,
  operation: O,
): `_${S}_${O}` {
  return `_${subject}_${operation}`;
}

/** ACL の 9 カラムのいずれかかどうかを返す。 */
export function isAclColumn(name: string): name is AclColumn {
  return (ACL_COLUMNS as readonly string[]).includes(name);
}

/**
 * 利用者が自由に定義できないカラム名かどうかを返す。
 * `RESERVED_COLUMNS` に加え、`_password_hash` など `_` 始まりの名前すべてが該当する。
 */
export function isReservedColumn(
  name: string,
): name is BaseColumn | `_${string}` {
  return (
    isReservedName(name) || (BASE_COLUMNS as readonly string[]).includes(name)
  );
}
