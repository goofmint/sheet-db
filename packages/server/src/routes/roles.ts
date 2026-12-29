import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import {
  aclReadFilterSql,
  aclToColumns,
  assertCan,
  fromCacheRow,
  mergeAclColumns,
  normalizeAcl,
  type Principal,
  principalFromContext,
  resolveCreateAcl,
  splitAclColumns,
  type ToParseObjectOptions,
} from "../acl/index.ts";
import {
  cacheContextFromHono,
  type CacheContext,
  type CacheRow,
  createCacheReader,
  ensureSheetCache,
} from "../cache/index.ts";
import { getConfig } from "../config/index.ts";
import { assertOperationTargets, getSheetWriter } from "../do/index.ts";
import {
  errorResponse,
  handleValidation,
  objectNotFound,
  validationError,
} from "../errors/index.ts";
import type { ParseEnv } from "../middleware/parse.ts";
import { isValidObjectId } from "../parse/index.ts";
import {
  assertInclude,
  compileWhere,
  executeQuery,
  includePointers,
  parseQueryParams,
  rewriteSubqueries,
} from "../query/index.ts";
import {
  DEFAULT_ROLE_ACL,
  GROUPS_SHEET,
  normalizeRoleFields,
  rewriteRoleOrder,
  rewriteRoleWhere,
  roleToParseObject,
} from "../roles/index.ts";
import {
  assertNoReservedKeys,
  assertSameObjectId,
  parseCustomObjectId,
} from "./_fields.ts";
import { FindObjectsQuerySchema, sheetNameOf } from "./classes.ts";

// 形式の誤りは 142 ではなく Parse と同じ 101 にするため、ハンドラで検証する
const RoleParamsSchema = z.object({
  objectId: z.string().openapi({ example: "Ed1nuqPvcm" }),
});

const selectionShape = {
  keys: z.string().optional().openapi({
    description: "返すフィールド（カンマ区切り）",
    example: "name,users",
  }),
  excludeKeys: z.string().optional().openapi({
    description: "除くフィールド（カンマ区切り）。`keys` より優先する",
  }),
  include: z.string().optional().openapi({
    description:
      "展開する Pointer（カンマ区切り）。`users` と `roles` は文字列の配列なので展開しない",
  }),
};

const RoleSchema = z
  .looseObject({
    objectId: z.string(),
    name: z.string().optional(),
    users: z.array(z.unknown()).optional().openapi({
      description: "メンバーの objectId",
    }),
    roles: z.array(z.unknown()).optional().openapi({
      description: "子グループの名前",
    }),
    ACL: z.record(z.string(), z.unknown()).optional(),
    createdAt: z.string().optional(),
    updatedAt: z.string().optional(),
  })
  .openapi({
    description:
      "グループ。`users` と `roles` は、Parse の Relation ではなく文字列の配列",
    example: {
      objectId: "Ed1nuqPvcm",
      name: "editors",
      users: ["u7Hk2mQp9a"],
      roles: ["admins"],
      ACL: { "*": { read: true } },
      createdAt: "2026-12-28T00:00:00.000Z",
      updatedAt: "2026-12-28T00:00:00.000Z",
    },
  });

const membersDescription =
  "`users` は objectId か `_User` の Pointer、`roles`（別名 `groups`）はグループ名か `_Role` の Pointer の配列。`AddRelation` / `RemoveRelation` などの操作でも指定できる。";

const RoleInputSchema = z.record(z.string(), z.unknown()).openapi({
  description: membersDescription,
  example: {
    name: "editors",
    users: {
      __op: "AddRelation",
      objects: [
        { __type: "Pointer", className: "_User", objectId: "u7Hk2mQp9a" },
      ],
    },
    ACL: { "*": { read: true } },
  },
});

const CreatedRoleSchema = z.object({
  objectId: z.string().openapi({ example: "Ed1nuqPvcm" }),
  createdAt: z.string().openapi({ example: "2026-12-28T00:00:00.000Z" }),
});
const UpdatedRoleSchema = z.object({
  updatedAt: z.string().openapi({ example: "2026-12-28T00:00:00.000Z" }),
});

const inputBody = {
  required: true,
  content: { "application/json": { schema: RoleInputSchema } },
};

const createRoleRoute = createRoute({
  method: "post",
  path: "/roles",
  summary: "グループの作成",
  description:
    "`name` は必須で、重複すると 142。`ACL` も必須だが、マスターキーでは省略でき、公開の読み取りだけを許可する。",
  request: { body: inputBody },
  responses: {
    201: {
      description: "作成したグループの ID と作成日時",
      headers: z.object({
        Location: z.string().openapi({
          description: "作成したグループのパス",
          example: "/parse/roles/Ed1nuqPvcm",
        }),
      }),
      content: { "application/json": { schema: CreatedRoleSchema } },
    },
    400: errorResponse(105, 111, 119, 142, 209),
    403: errorResponse(119),
    415: errorResponse(142),
    429: errorResponse(155),
    500: errorResponse(1),
  },
});

const listRolesRoute = createRoute({
  method: "get",
  path: "/roles",
  summary: "グループの検索",
  description: "読み取り権限の無いグループは、結果にも件数にも含めない。",
  request: { query: FindObjectsQuerySchema },
  responses: {
    200: {
      description: "条件に一致したグループ",
      content: {
        "application/json": {
          schema: z.object({
            results: z.array(RoleSchema),
            count: z.int().optional(),
          }),
        },
      },
    },
    400: errorResponse(102, 111, 209),
    403: errorResponse(119),
    429: errorResponse(155),
    500: errorResponse(1),
  },
});

const getRoleRoute = createRoute({
  method: "get",
  path: "/roles/{objectId}",
  summary: "グループの単体取得",
  description:
    "読み取り権限が無い場合も、存在しない場合と同じ 101 を返す。マスターキーは ACL をバイパスする。",
  request: {
    params: RoleParamsSchema,
    query: z.object(selectionShape),
  },
  responses: {
    200: {
      description: "取得したグループ",
      content: { "application/json": { schema: RoleSchema } },
    },
    400: errorResponse(102, 111, 209),
    403: errorResponse(119),
    404: errorResponse(101),
    429: errorResponse(155),
    500: errorResponse(1),
  },
});

const updateRoleRoute = createRoute({
  method: "put",
  path: "/roles/{objectId}",
  summary: "グループの更新",
  description:
    "送ったフィールドだけを変更する。更新権限が無い場合も、存在しない場合と同じ 101 を返す。名前を変えても、ACL や他のグループにある以前の名前は変わらない。",
  request: { params: RoleParamsSchema, body: inputBody },
  responses: {
    200: {
      description: "更新日時",
      content: { "application/json": { schema: UpdatedRoleSchema } },
    },
    400: errorResponse(105, 111, 119, 142, 209),
    403: errorResponse(119),
    404: errorResponse(101),
    415: errorResponse(142),
    429: errorResponse(155),
    500: errorResponse(1),
  },
});

const deleteRoleRoute = createRoute({
  method: "delete",
  path: "/roles/{objectId}",
  summary: "グループの削除",
  description:
    "シートの行を空欄にする。削除済みの場合と削除権限が無い場合も、存在しない場合と同じ 101 を返す。",
  request: { params: RoleParamsSchema },
  responses: {
    200: {
      description: "削除した。本文は空のオブジェクト",
      content: { "application/json": { schema: z.strictObject({}) } },
    },
    400: errorResponse(209),
    403: errorResponse(119),
    404: errorResponse(101),
    429: errorResponse(155),
    500: errorResponse(1),
  },
});

/** シートを直接編集した行には型の合わない値もありうるため、検証せずに返す。 */
const toResponse = (
  row: CacheRow,
  { keys, excludeKeys }: Pick<ToParseObjectOptions, "keys" | "excludeKeys">,
) =>
  roleToParseObject(row, { keys, excludeKeys }) as z.output<typeof RoleSchema>;

/** 権限のある行を返す。形式の誤った objectId、行が無い場合、権限が無い場合はすべて 101。 */
async function requireRole(
  c: Context<ParseEnv>,
  objectId: string,
  operation: "read" | "update" | "delete",
): Promise<{ ctx: CacheContext; principal: Principal; row: CacheRow }> {
  if (!isValidObjectId(objectId)) throw objectNotFound();
  // 無効なセッションでは、グループの有無にかかわらず 209 を返す
  const principal = await principalFromContext(c);
  const ctx = cacheContextFromHono(c);
  const row = await createCacheReader(ctx).getObject(GROUPS_SHEET, objectId);
  if (!row) throw objectNotFound();
  assertCan(splitAclColumns(fromCacheRow(row)).acl, operation, principal);
  return { ctx, principal, row };
}

/** 同じ名前のグループを作ると他人のグループの権限を得られるため、メタデータに頼らず拒否する。 */
const UNIQUE_COLUMNS = ["name"];

/** `/roles` 配下のルート（設計 §4.2）。 */
export const roles = new OpenAPIHono<ParseEnv>({
  defaultHook: handleValidation,
});

roles.openapi(createRoleRoute, async (c) => {
  const principal = await principalFromContext(c);
  const body = c.req.valid("json");
  const { ACL: bodyAcl, objectId, ...fields } = body;
  assertNoReservedKeys(fields);
  assertOperationTargets(body);
  const customId =
    objectId === undefined
      ? undefined
      : parseCustomObjectId(objectId, principal.isMaster);
  if (!principal.isMaster && (bodyAcl === undefined || bodyAcl === null)) {
    throw validationError("ACL is required.");
  }
  // シートのメタデータから `required` が外されていても、名前の無いグループを作らない
  if (fields.name === undefined) throw validationError("name is required.");
  const acl = resolveCreateAcl({
    bodyAcl,
    sheetName: GROUPS_SHEET,
    defaultAcl: DEFAULT_ROLE_ACL,
  });

  const ctx = cacheContextFromHono(c);
  const values = await normalizeRoleFields(ctx, principal, fields);
  const [allowAddColumn, writer] = await Promise.all([
    getConfig(ctx.db, c.env, "allow_add_column_via_api"),
    getSheetWriter(c.env),
  ]);
  const created = await writer.createRow(
    GROUPS_SHEET,
    mergeAclColumns(values, acl),
    {
      allowAddColumn,
      uniqueColumns: UNIQUE_COLUMNS,
      ...(customId !== undefined && { objectId: customId }),
    },
  );
  c.header("Location", `/roles/${created.objectId}`);
  return c.json(
    CreatedRoleSchema.parse({
      objectId: created.objectId,
      createdAt: created.values.createdAt,
    }),
    201,
  );
});

roles.openapi(listRolesRoute, async (c) => {
  const principal = await principalFromContext(c);
  const ctx = cacheContextFromHono(c);
  const limitMax = await getConfig(ctx.db, c.env, "query_limit_max");
  const params = parseQueryParams(c.req.query(), { limitMax });
  assertInclude(params.include);

  // サブクエリは Pointer に展開されるため、保存形式の値に直す前に実行する
  const aclSql = aclReadFilterSql(principal);
  const where = await rewriteSubqueries(params.where, {
    cacheCtx: ctx,
    sheetNameOf,
    aclSqlFor: () => aclSql,
    limitMax,
  });
  const compiled = compileWhere(await rewriteRoleWhere(ctx, principal, where));
  if (!(await ensureSheetCache(ctx, GROUPS_SHEET))) {
    return c.json({ results: [], ...(params.count && { count: 0 }) }, 200);
  }
  const { results: rows, ...rest } = await executeQuery(
    ctx.db,
    GROUPS_SHEET,
    { ...params, order: rewriteRoleOrder(params.order) },
    { aclSql, compiled },
  );
  const results = rows.map((row) => toResponse(row, params));
  await includePointers(results, params.include, {
    cacheCtx: ctx,
    principal,
    sheetNameOf,
  });
  return c.json({ results, ...rest }, 200);
});

roles.openapi(getRoleRoute, async (c) => {
  const { objectId } = c.req.valid("param");
  const { ctx, principal, row } = await requireRole(c, objectId, "read");
  const params = parseQueryParams(c.req.valid("query"), { limitMax: 1 });
  const role = toResponse(row, params);
  await includePointers([role], params.include, {
    cacheCtx: ctx,
    principal,
    sheetNameOf,
  });
  return c.json(role, 200);
});

roles.openapi(updateRoleRoute, async (c) => {
  const { objectId } = c.req.valid("param");
  if (!isValidObjectId(objectId)) throw objectNotFound();
  await principalFromContext(c);
  const body = c.req.valid("json");
  const { ACL: bodyAcl, objectId: bodyId, ...fields } = body;
  assertNoReservedKeys(fields);
  assertOperationTargets(body);
  assertSameObjectId(bodyId, objectId);
  const { ctx, principal } = await requireRole(c, objectId, "update");

  const values = await normalizeRoleFields(ctx, principal, fields);
  // 作成時と同じく、null は指定なしとして扱う
  const changes =
    bodyAcl === undefined || bodyAcl === null
      ? values
      : mergeAclColumns(values, aclToColumns(normalizeAcl(bodyAcl)));
  const [allowAddColumn, writer] = await Promise.all([
    getConfig(ctx.db, c.env, "allow_add_column_via_api"),
    getSheetWriter(c.env),
  ]);
  const updated = await writer.updateRow(GROUPS_SHEET, objectId, changes, {
    allowAddColumn,
    uniqueColumns: UNIQUE_COLUMNS,
  });
  // SDK の Relation を配列で上書きしないよう、操作の結果は返さない
  return c.json(
    UpdatedRoleSchema.parse({ updatedAt: updated.values.updatedAt }),
    200,
  );
});

roles.openapi(deleteRoleRoute, async (c) => {
  const { objectId } = c.req.valid("param");
  await requireRole(c, objectId, "delete");
  // キャッシュに残っていてもシートに行が無ければ、ここで 101 になる
  const writer = await getSheetWriter(c.env);
  await writer.deleteRow(GROUPS_SHEET, objectId);
  return c.json({}, 200);
});
