import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import {
  aclToColumns,
  assertCan,
  fromCacheRow,
  loadDefaultAcl,
  mergeAclColumns,
  normalizeAcl,
  principalFromContext,
  resolveCreateAcl,
  splitAclColumns,
  toParseObject,
  userToParseObject,
} from "../acl/index.ts";
import { cacheContextFromHono, createCacheReader } from "../cache/index.ts";
import { getConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import { getSheetWriter } from "../do/index.ts";
import {
  errorResponse,
  handleValidation,
  invalidClassName,
  invalidKeyName,
  objectNotFound,
} from "../errors/index.ts";
import type { ParseEnv } from "../middleware/parse.ts";
import { resolveSession } from "../middleware/session.ts";
import { isValidObjectId, objectIdSchema } from "../parse/index.ts";
import { includePointers } from "../query/index.ts";
import { assertSheetName } from "../sheets/index.ts";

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
const ClassParamsSchema = z.object({
  className: z.string().openapi({
    description: "クラス名（シート名）",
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
    "保存するフィールドと、任意の `ACL`。`createdAt` と `updatedAt` は無視する",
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
    400: errorResponse(103, 209),
    403: errorResponse(119),
    404: errorResponse(101),
    500: errorResponse(1),
  },
});

/** ACL カラムや `_password_hash` を、クライアントから直接書けないようにする。 */
function assertNoReservedKeys(fields: Readonly<Record<string, unknown>>): void {
  const name = Object.keys(fields).find((key) => key.startsWith("_"));
  if (name !== undefined) throw invalidKeyName(`Invalid key name: ${name}`);
}

/** クライアントが指定した objectId を検証する。マスターキーが無ければ 105。 */
function parseCustomObjectId(value: unknown, isMaster: boolean): string {
  if (!isMaster) {
    throw invalidKeyName("objectId is an invalid field name.");
  }
  // エラーに項目名を含めるため、オブジェクトとして検証する
  return z.object({ objectId: objectIdSchema }).parse({ objectId: value })
    .objectId;
}

/** 原子操作を指定したフィールドの、書き込み後の値。`Delete` で値が無くなったものは含まない。 */
function operationResults(
  fields: Readonly<Record<string, unknown>>,
  written: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(written).filter(([name]) => {
      const sent = Object.hasOwn(fields, name) ? fields[name] : undefined;
      return typeof sent === "object" && sent !== null && "__op" in sent;
    }),
  );
}

/** `/classes` 配下のルート。 */
export const classes = new OpenAPIHono<ParseEnv>({
  defaultHook: handleValidation,
});

classes.openapi(createObjectRoute, async (c) => {
  const { className } = c.req.valid("param");
  const sheetName = sheetNameOf(className);
  // TODO(T3-10): `_User` はサインアップ、`_Role` はグループ作成の処理に渡す
  if (BUILT_IN_CLASSES.has(className)) throw invalidClassName();
  // 作成に権限は要らないが、無効なセッションは匿名として扱わない
  await resolveSession(c);

  const { ACL: bodyAcl, objectId, ...fields } = c.req.valid("json");
  assertNoReservedKeys(fields);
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
  const acl = resolveCreateAcl({ bodyAcl, sheetName, defaultAcl });
  const { objectId: createdId, values } = await writer.createRow(
    sheetName,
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
  const sheetName = sheetNameOf(className);
  // TODO(T3-10): `_User` と `_Role` は、`/users` と `/roles` の更新処理に渡す
  if (BUILT_IN_CLASSES.has(className)) throw invalidClassName();
  if (!isValidObjectId(objectId)) throw objectNotFound();
  const principal = await principalFromContext(c);

  const { ACL: bodyAcl, objectId: bodyId, ...fields } = c.req.valid("json");
  assertNoReservedKeys(fields);
  if (bodyId !== undefined && bodyId !== objectId) {
    throw invalidKeyName("objectId cannot be changed.");
  }

  const context = cacheContextFromHono(c);
  const row = await createCacheReader(context).getObject(sheetName, objectId);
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
  const { values } = await writer.updateRow(sheetName, objectId, changes, {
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

classes.openapi(getObjectRoute, async (c) => {
  const { className, objectId } = c.req.valid("param");
  const { keys, excludeKeys, include = [] } = c.req.valid("query");
  const sheetName = sheetNameOf(className);
  if (!isValidObjectId(objectId)) throw objectNotFound();

  // 無効なセッションでは、オブジェクトの有無にかかわらず 209 を返す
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
