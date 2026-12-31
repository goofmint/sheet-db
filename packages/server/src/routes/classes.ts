import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import {
  aclReadFilterSql,
  aclToColumns,
  assertCan,
  fromCacheRow,
  loadDefaultAcl,
  mergeAclColumns,
  normalizeAcl,
  type Principal,
  principalFromContext,
  resolveCreateAcl,
  splitAclColumns,
  toParseObject,
  type ToParseObjectOptions,
  userToParseObject,
} from "../acl/index.ts";
import {
  cacheContextFromHono,
  type CacheRow,
  createCacheReader,
  ensureSheetCache,
} from "../cache/index.ts";
import { getConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import {
  assertOperationTargets,
  getSheetWriter,
  isOperation,
} from "../do/index.ts";
import {
  errorResponse,
  handleValidation,
  objectNotFound,
  operationForbidden,
} from "../errors/index.ts";
import { FILES_SHEET } from "../files/index.ts";
import type { ParseEnv } from "../middleware/parse.ts";
import { resolveSession } from "../middleware/session.ts";
import { isValidObjectId } from "../parse/index.ts";
import {
  assertSearchableUserOrder,
  assertSearchableUserWhere,
  compileWhere,
  assertInclude,
  executeQuery,
  includePointers,
  parseQueryParams,
  rewriteSubqueries,
} from "../query/index.ts";
import { assertSheetName } from "../sheets/index.ts";
import {
  assertNoReservedKeys,
  assertSameObjectId,
  parseCustomObjectId,
} from "./_fields.ts";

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
export function sheetNameOf(className: string): string {
  const builtIn = BUILT_IN_CLASSES.get(className);
  if (builtIn !== undefined) return builtIn;
  assertSheetName(className);
  return className;
}

/** ファイルのメタ情報を読み取るためのクラス名。書き込みは `/files` で行う。 */
const FILE_CLASS = "_File";

/** 取得と検索の対象にするシート名を返す。使えないクラス名なら 103。 */
function readableSheetOf(className: string): string {
  if (className === FILE_CLASS) return FILES_SHEET;
  assertSheetName(className);
  return className;
}

/** カンマ区切りのフィールド名。空なら指定なしとして扱う。 */
export const fieldListSchema = z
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
const ClassParamsSchema = z.object({
  className: z.string().openapi({
    description:
      "クラス名（シート名）。`_User` と `_Role` は、`/users` と `/roles` と同じ処理になる。`_File`（ファイルのメタ情報）は取得と検索だけに使える",
    example: "GameScore",
  }),
});
const ObjectParamsSchema = ClassParamsSchema.extend({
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

// 形式の誤りを 142 ではなく 102 にするため、値は `parseQueryParams()` で検証する
export const FindObjectsQuerySchema = z.object({
  where: z.string().optional().openapi({
    description: "検索条件の JSON",
    example: '{"score":{"$gte":1000}}',
  }),
  order: z.string().optional().openapi({
    description: "並び順（カンマ区切り）。`-` を付けると降順",
    example: "-score,createdAt",
  }),
  limit: z.string().optional().openapi({
    description:
      "返す件数の上限。省略時は 100。設定 `query_limit_max` を超える値は切り詰める",
    example: "20",
  }),
  skip: z.string().optional().openapi({
    description: "先頭から読み飛ばす件数",
    example: "0",
  }),
  count: z.string().optional().openapi({
    description:
      "`1` なら、`limit` と `skip` を適用する前の件数を `count` で返す",
    example: "1",
  }),
  keys: z.string().optional().openapi({
    description: "返すフィールド（カンマ区切り）",
    example: "score,playerName",
  }),
  excludeKeys: z.string().optional().openapi({
    description: "除くフィールド（カンマ区切り）。`keys` より優先する",
  }),
  include: z.string().optional().openapi({
    description:
      "展開する Pointer（カンマ区切り）。`author.company` のように 3 段まで指定できる",
    example: "author,author.company",
  }),
});

export const FindResultSchema = z.object({
  results: z.array(ParseObjectSchema),
  count: z.int().nonnegative().optional().openapi({
    description: "条件に一致する件数。`count=1` のときだけ返す",
  }),
});

const findObjectsRoute = createRoute({
  method: "get",
  path: "/classes/{className}",
  summary: "オブジェクトの検索",
  description:
    "読み取り権限の無いオブジェクトは、結果にも件数にも含めない。マスターキーは ACL をバイパスする。存在しないクラスは空の結果になる。",
  request: { params: ClassParamsSchema, query: FindObjectsQuerySchema },
  responses: {
    200: {
      description: "条件に一致したオブジェクト",
      content: { "application/json": { schema: FindResultSchema } },
    },
    400: errorResponse(102, 103, 111, 209),
    403: errorResponse(119),
    500: errorResponse(1),
  },
});

const getObjectRoute = createRoute({
  method: "get",
  path: "/classes/{className}/{objectId}",
  summary: "オブジェクトの単体取得",
  description:
    "読み取り権限が無い場合も、存在しない場合と同じ 101 を返す。マスターキーは ACL をバイパスする。",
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

const CreateObjectSchema = z.record(z.string(), z.unknown()).openapi({
  description:
    "保存するフィールドと、任意の `ACL`。原子操作（`__op`）も指定できる。`createdAt` と `updatedAt` は無視する",
  example: { score: 1337, ACL: { "*": { read: true } } },
});

const CreatedObjectSchema = z.object({
  objectId: z.string().openapi({ example: "Ed1nuqPvcm" }),
  createdAt: z.string().openapi({ example: "2026-12-28T00:00:00.000Z" }),
});

const createObjectRoute = createRoute({
  method: "post",
  path: "/classes/{className}",
  summary: "オブジェクトの作成",
  description:
    "クラスのシートやフィールドのカラムが無ければ、設定で禁止されていない限り追加する。`objectId` の指定にはマスターキーが必要。",
  request: {
    params: ClassParamsSchema,
    body: {
      required: true,
      content: { "application/json": { schema: CreateObjectSchema } },
    },
  },
  responses: {
    201: {
      description: "作成したオブジェクトの ID と作成日時",
      headers: z.object({
        Location: z.string().openapi({
          description: "作成したオブジェクトのパス",
          example: "/parse/classes/GameScore/Ed1nuqPvcm",
        }),
      }),
      content: { "application/json": { schema: CreatedObjectSchema } },
    },
    400: errorResponse(103, 105, 111, 119, 141, 142, 209),
    403: errorResponse(119),
    415: errorResponse(142),
    500: errorResponse(1),
  },
});

const UpdateObjectSchema = z.record(z.string(), z.unknown()).openapi({
  description:
    "変更するフィールドと、任意の `ACL`。原子操作（`__op`）も指定できる。`createdAt` と `updatedAt` は無視する",
  example: { playerName: "Sean", score: { __op: "Increment", amount: 1 } },
});

const UpdatedObjectSchema = z
  .object({
    updatedAt: z.string().openapi({ example: "2026-12-28T00:00:00.000Z" }),
  })
  .catchall(z.unknown());

const updateObjectRoute = createRoute({
  method: "put",
  path: "/classes/{className}/{objectId}",
  summary: "オブジェクトの更新",
  description:
    "送ったフィールドだけを変更する。更新権限が無い場合も、存在しない場合と同じ 101 を返す。マスターキーは ACL をバイパスする。",
  request: {
    params: ObjectParamsSchema,
    body: {
      required: true,
      content: { "application/json": { schema: UpdateObjectSchema } },
    },
  },
  responses: {
    200: {
      description: "更新日時と、原子操作を適用したフィールドの新しい値",
      content: { "application/json": { schema: UpdatedObjectSchema } },
    },
    400: errorResponse(103, 105, 111, 119, 142, 209),
    403: errorResponse(119),
    404: errorResponse(101),
    415: errorResponse(142),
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
    400: errorResponse(103, 119, 209),
    403: errorResponse(119),
    404: errorResponse(101),
    500: errorResponse(1),
  },
});

/** 原子操作を指定したフィールドの、書き込み後の値。`Delete` で値が無くなったものは含まない。 */
export function operationResults(
  fields: Readonly<Record<string, unknown>>,
  written: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(written).filter(
      ([name]) => Object.hasOwn(fields, name) && isOperation(fields[name]),
    ),
  );
}

/** キャッシュの行を、主体に見せてよい Parse 形式にする。読み取り権限は確かめない。 */
function toResponseObject(
  sheetName: string,
  row: CacheRow,
  principal: Principal,
  options: Pick<ToParseObjectOptions, "keys" | "excludeKeys">,
): Record<string, unknown> {
  const values = fromCacheRow(row);
  return sheetName === USERS_SHEET
    ? userToParseObject(values, {
        ...options,
        forOwner: principal.isMaster || principal.userObjectId === row.objectId,
      })
    : toParseObject(values, options);
}

/**
 * クエリ文字列の条件でシートを検索し、応答の本文を返す（設計 §4.2、§4.3）。
 * `/users` のように、クラス名をパスに持たない検索でも使える。
 */
export async function findObjects(
  c: Context<ParseEnv>,
  sheetName: string,
): Promise<z.output<typeof FindResultSchema>> {
  const principal = await principalFromContext(c);
  const cacheCtx = cacheContextFromHono(c);
  const { db } = cacheCtx;
  const limitMax = await getConfig(db, c.env, "query_limit_max");
  const params = parseQueryParams(c.req.query(), { limitMax });
  if (sheetName === USERS_SHEET && !principal.isMaster) {
    assertSearchableUserWhere(params.where);
    assertSearchableUserOrder(params.order);
  }

  assertInclude(params.include);

  // 不正な条件は、シートの有無にかかわらず 102 にする
  const aclSql = aclReadFilterSql(principal);
  const compiled = compileWhere(
    await rewriteSubqueries(params.where, {
      cacheCtx,
      sheetNameOf,
      aclSqlFor: () => aclSql,
      limitMax,
    }),
  );
  if (!(await ensureSheetCache(cacheCtx, sheetName))) {
    return { results: [], ...(params.count && { count: 0 }) };
  }

  const { results: rows, ...rest } = await executeQuery(db, sheetName, params, {
    aclSql,
    compiled,
  });
  const results = rows.map((row) =>
    toResponseObject(sheetName, row, principal, params),
  );
  await includePointers(results, params.include, {
    cacheCtx,
    principal,
    sheetNameOf,
  });
  return { results, ...rest };
}

/**
 * `/classes` 配下のルート。`_User` と `_Role` へのリクエストは `createParseApi()` が
 * `/users` と `/roles` に振り分けるため、ここには届かない。`_File` は読み取り専用で、
 * その他の `_` 始まりのクラス名は 103 にする。
 */
export const classes = new OpenAPIHono<ParseEnv>({
  defaultHook: handleValidation,
});

// 本文の検証より先に拒否するため、各ルートより前に登録する
classes.on(["POST", "PUT", "DELETE"], `/classes/${FILE_CLASS}/*`, () => {
  throw operationForbidden(
    `${FILE_CLASS} is read-only. Use /files to upload or delete files.`,
  );
});

classes.openapi(createObjectRoute, async (c) => {
  const { className } = c.req.valid("param");
  assertSheetName(className);
  // 作成に権限は要らないが、無効なセッションは匿名として扱わない
  await resolveSession(c);

  const body = c.req.valid("json");
  const { ACL: bodyAcl, objectId, ...fields } = body;
  assertNoReservedKeys(fields);
  assertOperationTargets(body);
  const customId =
    objectId === undefined
      ? undefined
      : parseCustomObjectId(objectId, c.var.parse.isMaster);

  const db = createDb(c.env.DB);
  const [defaultAcl, allowAddColumn, allowCreateSheet, writer] =
    await Promise.all([
      loadDefaultAcl(db, c.env),
      getConfig(db, c.env, "allow_add_column_via_api"),
      getConfig(db, c.env, "allow_create_sheet_via_api"),
      getSheetWriter(c.env),
    ]);
  const acl = resolveCreateAcl({
    bodyAcl,
    sheetName: className,
    defaultAcl,
  });
  const { objectId: createdId, values } = await writer.createRow(
    className,
    mergeAclColumns(fields, acl),
    {
      allowAddColumn,
      allowCreateSheet,
      ...(customId !== undefined && { objectId: customId }),
    },
  );

  c.header("Location", `/classes/${className}/${createdId}`);
  return c.json(
    CreatedObjectSchema.parse({
      objectId: createdId,
      createdAt: values.createdAt,
    }),
    201,
  );
});

classes.openapi(updateObjectRoute, async (c) => {
  const { className, objectId } = c.req.valid("param");
  assertSheetName(className);
  if (!isValidObjectId(objectId)) throw objectNotFound();
  const principal = await principalFromContext(c);

  const body = c.req.valid("json");
  const { ACL: bodyAcl, objectId: bodyId, ...fields } = body;
  assertNoReservedKeys(fields);
  assertOperationTargets(body);
  assertSameObjectId(bodyId, objectId);

  const context = cacheContextFromHono(c);
  const row = await createCacheReader(context).getObject(className, objectId);
  if (!row) throw objectNotFound();
  assertCan(splitAclColumns(fromCacheRow(row)).acl, "update", principal);

  // 作成時と同じく、null は指定なしとして扱う
  const changes =
    bodyAcl === undefined || bodyAcl === null
      ? fields
      : mergeAclColumns(fields, aclToColumns(normalizeAcl(bodyAcl)));
  const [allowAddColumn, writer] = await Promise.all([
    getConfig(context.db, c.env, "allow_add_column_via_api"),
    getSheetWriter(c.env),
  ]);
  const { values } = await writer.updateRow(className, objectId, changes, {
    allowAddColumn,
  });

  return c.json(
    UpdatedObjectSchema.parse({
      ...operationResults(fields, values),
      updatedAt: values.updatedAt,
    }),
    200,
  );
});

classes.openapi(findObjectsRoute, async (c) => {
  const { className } = c.req.valid("param");
  return c.json(await findObjects(c, readableSheetOf(className)), 200);
});

classes.openapi(getObjectRoute, async (c) => {
  const { className, objectId } = c.req.valid("param");
  const { keys, excludeKeys, include = [] } = c.req.valid("query");
  const sheetName = readableSheetOf(className);
  if (!isValidObjectId(objectId)) throw objectNotFound();

  // 無効なセッションでは、オブジェクトの有無にかかわらず 209 を返す
  const principal = await principalFromContext(c);
  const cacheCtx = cacheContextFromHono(c);
  const reader = createCacheReader(cacheCtx);
  const row = await reader.getObject(sheetName, objectId);
  if (!row) throw objectNotFound();

  assertCan(splitAclColumns(fromCacheRow(row)).acl, "read", principal);

  const object = toParseObject(fromCacheRow(row), { keys, excludeKeys });
  await includePointers([object], include, {
    cacheCtx,
    principal,
    sheetNameOf,
  });
  return c.json(object, 200);
});

classes.openapi(deleteObjectRoute, async (c) => {
  const { className, objectId } = c.req.valid("param");
  assertSheetName(className);
  if (!isValidObjectId(objectId)) throw objectNotFound();

  const principal = await principalFromContext(c);
  const reader = createCacheReader(cacheContextFromHono(c));
  const row = await reader.getObject(className, objectId);
  if (!row) throw objectNotFound();
  assertCan(splitAclColumns(fromCacheRow(row)).acl, "delete", principal);

  // キャッシュに残っていてもシートに行が無ければ、ここで 101 になる
  const writer = await getSheetWriter(c.env);
  await writer.deleteRow(className, objectId);
  return c.json({}, 200);
});
