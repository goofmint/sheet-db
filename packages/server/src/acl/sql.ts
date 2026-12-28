import type { AclOperation } from "@sheetdb/shared";
import { or, type SQL, sql } from "drizzle-orm";
import { cacheRows } from "../db/schema.ts";
import type { Principal } from "./evaluate.ts";

const ACL_COLUMNS_BY_OPERATION = {
  read: {
    public: cacheRows.publicRead,
    users: cacheRows.usersRead,
    groups: cacheRows.groupsRead,
  },
  update: {
    public: cacheRows.publicUpdate,
    users: cacheRows.usersUpdate,
    groups: cacheRows.groupsUpdate,
  },
  delete: {
    public: cacheRows.publicDelete,
    users: cacheRows.usersDelete,
    groups: cacheRows.groupsDelete,
  },
} as const;

type IdListColumn = (typeof ACL_COLUMNS_BY_OPERATION)[AclOperation][
  "users" | "groups"];

/**
 * ACL の配列カラムを `json_each` で展開する。NULL、壊れた JSON、配列以外は
 * 空の配列とみなす。`json_each` は壊れた JSON でエラーになり、1 行の不正な値が
 * クエリ全体を失敗させるため。要素が配列やオブジェクトだと `value` は JSON 文字列に
 * なるため、呼び出し側は `type = 'text'` で文字列の要素に限る。
 */
const eachId = (column: IdListColumn): SQL =>
  sql`json_each(CASE WHEN json_valid(${column}) THEN CASE json_type(${column}) WHEN 'array' THEN ${column} ELSE '[]' END ELSE '[]' END)`;

function aclFilterSql(principal: Principal, op: AclOperation): SQL | undefined {
  if (principal.isMaster) return undefined;

  const columns = ACL_COLUMNS_BY_OPERATION[op];
  // バインド変数を増やさないよう、定数は SQL に直接書く
  const isPublic = sql`${columns.public} = 1`;
  const { userObjectId, groups } = principal;
  if (userObjectId === undefined) return isPublic;

  return or(
    isPublic,
    groups.size > 0
      ? sql`EXISTS (SELECT 1 FROM ${eachId(columns.groups)} AS g WHERE g.type = 'text' AND g.value IN (SELECT mine.value FROM json_each(${JSON.stringify([...groups])}) AS mine))`
      : undefined,
    sql`EXISTS (SELECT 1 FROM ${eachId(columns.users)} AS u WHERE u.type = 'text' AND u.value = ${userObjectId})`,
  );
}

/**
 * 主体が取得できる `cache_rows` の行だけに絞る条件を返す（設計 §3.2、§4.3）。
 * 判定は `canRead()` と一致する。
 *
 * `undefined` はマスターキーで、絞り込みが不要なことを表す。`and()` と
 * `queryCacheRows()` の `where` にはそのまま渡せる。バインド変数は最大 2 個で、
 * 所属グループの数によって増えない。
 */
export function aclReadFilterSql(principal: Principal): SQL | undefined {
  return aclFilterSql(principal, "read");
}

/**
 * `aclReadFilterSql()` の更新・削除版。判定は `canUpdate()` / `canDelete()` と一致する。
 * キャッシュは古いことがあるため、事前の確認にだけ使う。
 */
export function aclWriteFilterSql(
  principal: Principal,
  op: Exclude<AclOperation, "read">,
): SQL | undefined {
  return aclFilterSql(principal, op);
}
