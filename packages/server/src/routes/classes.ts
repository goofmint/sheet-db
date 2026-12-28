import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import {
  assertCan,
  fromCacheRow,
  principalFromContext,
  splitAclColumns,
  toParseObject,
  userToParseObject,
} from "../acl/index.ts";
import { createCacheReader } from "../cache/index.ts";
import { getSheetWriter } from "../do/index.ts";
import {
  errorResponse,
  handleValidation,
  invalidClassName,
  objectNotFound,
} from "../errors/index.ts";
import type { ParseEnv } from "../middleware/parse.ts";
import { isValidObjectId } from "../parse/index.ts";
import { includePointers } from "../query/index.ts";
import { assertSheetName } from "../sheets/index.ts";
import { cacheContextFromHono } from "./_context.ts";

const USERS_SHEET = "_Users";

/** Parse の組み込みクラスと、対応する既定シート。 */
const BUILT_IN_CLASSES: ReadonlyMap<string, string> = new Map([
  ["_User", USERS_SHEET],
  ["_Role", "_Groups"],
]);

/**
 * クラス名に対応するシート名を返す。使えない名前なら 103。
 * `_` 始まりで受け付けるのは `_User` と `_Role` だけで、`_Users` などのシート名も拒否する。
 */
// TODO(T3-10): `/users` と `/roles` の実装後、組み込みクラスはその処理に渡す
function sheetNameOf(className: string): string {
  const builtIn = BUILT_IN_CLASSES.get(className);
  if (builtIn !== undefined) return builtIn;
  assertSheetName(className);
  return className;
}

/** カンマ区切りのフィールド名。空なら指定なしとして扱う。 */
const fieldListSchema = z
  .string()
  .optional()
  .transform((value) => {
    const names = value
      ?.split(",")
      .map((name) => name.trim())
      .filter((name) => name !== "");
    return names?.length ? names : undefined;
  });

// 形式の誤りは 142 ではなく Parse と同じ 103 / 101 にするため、ハンドラで検証する
const ObjectParamsSchema = z.object({
  className: z.string().openapi({
    description: "クラス名（シート名）",
    example: "GameScore",
  }),
  objectId: z.string().openapi({ example: "Ed1nuqPvcm" }),
});

const GetObjectQuerySchema = z.object({
  keys: fieldListSchema.openapi({
    type: "string",
    description: "返すフィールド（カンマ区切り）",
    example: "score,playerName",
  }),
  excludeKeys: fieldListSchema.openapi({
    type: "string",
    description: "除くフィールド（カンマ区切り）。`keys` より優先する",
  }),
  include: fieldListSchema.openapi({
    type: "string",
    description:
      "展開する Pointer（カンマ区切り）。`author.company` のように 3 段まで指定できる",
    example: "author,author.company",
  }),
});

const ParseObjectSchema = z.record(z.string(), z.unknown()).openapi({
  description: "Parse 形式のオブジェクト",
  example: {
    objectId: "Ed1nuqPvcm",
    createdAt: "2026-12-28T00:00:00.000Z",
    updatedAt: "2026-12-28T00:00:00.000Z",
    score: 1337,
    ACL: { "*": { read: true } },
  },
});

const getObjectRoute = createRoute({
  method: "get",
  path: "/classes/{className}/{objectId}",
  summary: "オブジェクトの単体取得",
  description:
    "読み取り権限が無い場合も、存在しない場合と同じ 101 を返す。マスターキーは ACL をバイパスする。グループに与えた読み取り権限にはまだ対応していない。",
  request: { params: ObjectParamsSchema, query: GetObjectQuerySchema },
  responses: {
    200: {
      description: "取得したオブジェクト",
      content: { "application/json": { schema: ParseObjectSchema } },
    },
    400: errorResponse(102, 103, 111, 209),
    403: errorResponse(119),
    404: errorResponse(101),
    500: errorResponse(1),
  },
});

const deleteObjectRoute = createRoute({
  method: "delete",
  path: "/classes/{className}/{objectId}",
  summary: "オブジェクトの削除",
  description:
    "シートの行を空欄にする。削除済みの場合と削除権限が無い場合も、存在しない場合と同じ 101 を返す。マスターキーは ACL をバイパスする。",
  request: { params: ObjectParamsSchema },
  responses: {
    200: {
      description: "削除した。本文は空のオブジェクト",
      content: { "application/json": { schema: z.strictObject({}) } },
    },
    400: errorResponse(103, 209),
    403: errorResponse(119),
    404: errorResponse(101),
    500: errorResponse(1),
  },
});

/** `/classes` 配下のルート。 */
export const classes = new OpenAPIHono<ParseEnv>({
  defaultHook: handleValidation,
}).openapi(getObjectRoute, async (c) => {
  const { className, objectId } = c.req.valid("param");
  const { keys, excludeKeys, include = [] } = c.req.valid("query");
  const sheetName = sheetNameOf(className);
  if (!isValidObjectId(objectId)) throw objectNotFound();

  // 無効なセッションでは、オブジェクトの有無にかかわらず 209 を返す
  // TODO(T4-3): resolveGroups を渡し、グループの権限を評価する
  const principal = await principalFromContext(c);
  const cacheCtx = cacheContextFromHono(c);
  const reader = createCacheReader(cacheCtx);
  const row = await reader.getObject(sheetName, objectId);
  if (!row) throw objectNotFound();

  const values = fromCacheRow(row);
  assertCan(splitAclColumns(values).acl, "read", principal);

  const options = { keys, excludeKeys };
  const object =
    sheetName === USERS_SHEET
      ? userToParseObject(values, {
          ...options,
          forOwner: principal.isMaster || principal.userObjectId === objectId,
        })
      : toParseObject(values, options);
  await includePointers([object], include, {
    cacheCtx,
    principal,
    sheetNameOf,
  });
  return c.json(object, 200);
});

classes.openapi(deleteObjectRoute, async (c) => {
  const { className, objectId } = c.req.valid("param");
  const sheetName = sheetNameOf(className);
  // TODO(T3-10): `/users` と `/roles` の削除処理に渡す
  if (BUILT_IN_CLASSES.has(className)) throw invalidClassName();
  if (!isValidObjectId(objectId)) throw objectNotFound();

  const principal = await principalFromContext(c);
  const reader = createCacheReader(cacheContextFromHono(c));
  const row = await reader.getObject(sheetName, objectId);
  if (!row) throw objectNotFound();
  assertCan(splitAclColumns(fromCacheRow(row)).acl, "delete", principal);

  // キャッシュに残っていてもシートに行が無ければ、ここで 101 になる
  const writer = await getSheetWriter(c.env);
  await writer.deleteRow(sheetName, objectId);
  return c.json({}, 200);
});
