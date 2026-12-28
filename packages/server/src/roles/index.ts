import type { ParseAcl } from "@sheetdb/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import {
  canRead,
  fromCacheRow,
  groupNameSchema,
  type Principal,
  splitAclColumns,
  toParseObject,
  type ToParseObjectOptions,
} from "../acl/index.ts";
import {
  type CacheContext,
  type CacheRow,
  ensureSheetCache,
  queryCacheRows,
} from "../cache/index.ts";
import { cacheRows } from "../db/schema.ts";
import {
  fromZodError,
  invalidQuery,
  operationForbidden,
  validationError,
} from "../errors/index.ts";
import { objectIdSchema } from "../parse/index.ts";
import {
  objectSchema,
  type OrderKey,
  parseField as parseQueryField,
} from "../query/index.ts";

/** グループの保存先のシート。Parse のクラス名は `_Role`。 */
export const GROUPS_SHEET = "_Groups";

/**
 * マスターキーで `ACL` を省略したときの ACL。
 * 誰でも書けるグループは権限の昇格に使われるため、`default_acl` は使わない。
 */
export const DEFAULT_ROLE_ACL: ParseAcl = { "*": { read: true } };

/** `_Groups` の行を読み取れるか。 */
export function canReadRole(row: CacheRow, principal: Principal): boolean {
  return canRead(splitAclColumns(fromCacheRow(row)).acl, principal);
}

/** `_Groups` の行を応答の形にする。子グループの `groups` は、Parse に合わせて `roles` で返す。 */
export function roleToParseObject(
  row: CacheRow,
  options?: ToParseObjectOptions,
): Record<string, unknown> {
  const { groups = [], users = [], ...rest } = fromCacheRow(row);
  return toParseObject({ ...rest, users, roles: groups }, options);
}

/** objectId からグループ名を引く。読み取れないグループは、存在しないものとして含めない。 */
async function findRoleNames(
  ctx: CacheContext,
  principal: Principal,
  objectIds: ReadonlySet<string>,
): Promise<ReadonlyMap<string, string>> {
  if (objectIds.size === 0 || !(await ensureSheetCache(ctx, GROUPS_SHEET))) {
    return new Map();
  }
  // D1 のバインド変数の上限に触れないよう、JSON 配列 1 個で渡す
  const rows = await queryCacheRows(ctx.db, GROUPS_SHEET, {
    where: sql`${cacheRows.objectId} IN (SELECT value FROM json_each(${JSON.stringify([...objectIds])}))`,
  });
  return new Map(
    rows
      .filter((row) => canReadRole(row, principal))
      .flatMap(({ objectId, data }) =>
        typeof data.name === "string" ? [[objectId, data.name] as const] : [],
      ),
  );
}

// --- 作成・更新の入力 ---

const pointerSchema = <Name extends string>(className: Name) =>
  z.object({
    __type: z.literal("Pointer"),
    className: z.literal(className),
    objectId: objectIdSchema,
  });
const userPointerSchema = pointerSchema("_User");
const rolePointerSchema = pointerSchema("_Role");

const usersSchema = z.array(
  z.union([
    objectIdSchema,
    userPointerSchema.transform(({ objectId }) => objectId),
  ]),
);
const rolesSchema = z.array(z.union([groupNameSchema, rolePointerSchema]));

/**
 * メンバーに使える操作と、`SheetWriter` に渡す操作。
 * メンバーは集合なので、`Add` でも重複させない。
 */
const MEMBER_OPERATIONS: ReadonlyMap<unknown, "AddUnique" | "Remove"> = new Map(
  [
    ["AddRelation", "AddUnique"],
    ["Add", "AddUnique"],
    ["AddUnique", "AddUnique"],
    ["RemoveRelation", "Remove"],
    ["Remove", "Remove"],
  ],
);

/** エラーに項目名を含めるため、オブジェクトとして検証する。 */
function parseField<Schema extends z.ZodType>(
  field: string,
  schema: Schema,
  value: unknown,
): z.output<Schema> {
  const parsed = z.object({ [field]: schema }).safeParse({ [field]: value });
  if (!parsed.success) throw fromZodError(parsed.error);
  return parsed.data[field] as z.output<Schema>;
}

/** 配列か操作で指定されたメンバーを、文字列の配列か `SheetWriter` の操作にする。 */
async function normalizeMembers<Schema extends z.ZodType<unknown[]>>(
  field: string,
  schema: Schema,
  input: unknown,
  toKeys: (members: z.output<Schema>) => string[] | Promise<string[]>,
): Promise<unknown> {
  const keysOf = async (members: unknown) => [
    ...new Set(await toKeys(parseField(field, schema, members))),
  ];
  const object = objectSchema.safeParse(input);
  if (!object.success || !Object.hasOwn(object.data, "__op")) {
    return keysOf(input);
  }
  const { __op, objects } = object.data;
  if (__op === "Delete") return [];
  const operation = MEMBER_OPERATIONS.get(__op);
  if (operation === undefined) {
    throw operationForbidden(`${field}: unsupported operation.`);
  }
  return { __op: operation, objects: await keysOf(objects) };
}

/**
 * `/roles` の本文（`ACL` を除く）を、`_Groups` のカラムの値にする（設計 §2.4）。
 * `users` は objectId、`roles`（別名 `groups`）はグループ名に揃える。
 * グループの Pointer が指す先が無いか、読み取れなければ 142。
 */
export async function normalizeRoleFields(
  ctx: CacheContext,
  principal: Principal,
  fields: Readonly<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  const { name, users, roles, groups, ...rest } = fields;
  if (roles !== undefined && groups !== undefined) {
    throw validationError("roles and groups cannot be specified together.");
  }
  const values: Record<string, unknown> = { ...rest };
  if (name !== undefined) {
    values.name = parseField("name", groupNameSchema, name);
  }
  if (users !== undefined) {
    values.users = await normalizeMembers(
      "users",
      usersSchema,
      users,
      (ids) => ids,
    );
  }
  const children = roles === undefined ? groups : roles;
  if (children !== undefined) {
    const field = roles === undefined ? "groups" : "roles";
    values.groups = await normalizeMembers(
      field,
      rolesSchema,
      children,
      async (members) => {
        const pointers = members.filter((member) => typeof member !== "string");
        const names = await findRoleNames(
          ctx,
          principal,
          new Set(pointers.map(({ objectId }) => objectId)),
        );
        return members.map((member) => {
          if (typeof member === "string") return member;
          const found = names.get(member.objectId);
          if (found === undefined) {
            throw validationError(`${field} contains an unknown role.`);
          }
          return found;
        });
      },
    );
  }
  return values;
}

// --- 検索条件 ---

/** 調べる節の上限。`compileWhere()` の条件数の上限（50）より大きくする。 */
const MAX_WHERE_NODES = 100;

type ConvertPointer = (pointer: unknown) => unknown;

/** 値と演算子の引数（配列なら要素）にある Pointer を置き換える。 */
function convertPointers(
  input: unknown,
  convert: ConvertPointer,
  depth = 0,
): unknown {
  if (Array.isArray(input)) {
    return input.map((item: unknown) => convert(item));
  }
  const object = objectSchema.safeParse(input);
  if (depth > 0 || !object.success || Object.hasOwn(object.data, "__type")) {
    return convert(input);
  }
  return Object.fromEntries(
    Object.entries(object.data).map(([operator, value]) => [
      operator,
      convertPointers(value, convert, depth + 1),
    ]),
  );
}

function mapRoleWhere(
  where: unknown,
  converters: { user: ConvertPointer; role: ConvertPointer },
): unknown {
  let nodes = 0;
  const visit = (input: unknown): unknown => {
    nodes += 1;
    if (nodes > MAX_WHERE_NODES) {
      throw invalidQuery("where has too many conditions.");
    }
    const object = objectSchema.safeParse(input);
    // 誤りは `compileWhere()` が報告する
    if (!object.success) return input;
    if (
      Object.hasOwn(object.data, "roles") &&
      Object.hasOwn(object.data, "groups")
    ) {
      // 同じカラムを指すため、片方の条件が失われる
      throw invalidQuery("roles and groups cannot be specified together.");
    }
    return Object.fromEntries(
      Object.entries(object.data).map(([key, value]): [string, unknown] => {
        if (key.startsWith("$")) {
          return [key, Array.isArray(value) ? value.map(visit) : value];
        }
        if (key === "users") {
          return [key, convertPointers(value, converters.user)];
        }
        if (key === "roles" || key === "groups") {
          return ["groups", convertPointers(value, converters.role)];
        }
        return [key, value];
      }),
    );
  };
  return visit(where);
}

/**
 * `/roles` の `where` を、`_Groups` のカラムに対する条件にする。結果は `compileWhere()` に渡す。
 * Parse SDK の `query.equalTo("users", user)` が使えるよう、Pointer は保存形式の値に直す。
 * 指す先の無いグループの Pointer は残し、どの行とも一致しないようにする。
 */
export async function rewriteRoleWhere(
  ctx: CacheContext,
  principal: Principal,
  where: unknown,
): Promise<unknown> {
  const roleIds = new Set<string>();
  const user: ConvertPointer = (value) => {
    const pointer = userPointerSchema.safeParse(value);
    return pointer.success ? pointer.data.objectId : value;
  };
  const rewritten = mapRoleWhere(where, {
    user,
    role(value) {
      const pointer = rolePointerSchema.safeParse(value);
      if (pointer.success) roleIds.add(pointer.data.objectId);
      return value;
    },
  });
  if (roleIds.size === 0) return rewritten;

  const names = await findRoleNames(ctx, principal, roleIds);
  return mapRoleWhere(rewritten, {
    user,
    role(value) {
      const pointer = rolePointerSchema.safeParse(value);
      return (pointer.success && names.get(pointer.data.objectId)) || value;
    },
  });
}

/** `/roles` の `order` にある `roles` を、保存先のカラム名 `groups` に直す。 */
export function rewriteRoleOrder(order: readonly OrderKey[]): OrderKey[] {
  return order.map((key) =>
    key.field.name === "roles"
      ? { ...key, field: parseQueryField("groups") }
      : key,
  );
}
