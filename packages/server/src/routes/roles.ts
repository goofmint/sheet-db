import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import {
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
import { getSheetWriter } from "../do/index.ts";
import {
  errorResponse,
  handleValidation,
  objectNotFound,
  validationError,
} from "../errors/index.ts";
import type { ParseEnv } from "../middleware/parse.ts";
import { isValidObjectId } from "../parse/index.ts";
import {
  compileWhere,
  type CompiledWhere,
  executeQuery,
  parseQueryParams,
} from "../query/index.ts";
import {
  canReadRole,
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
};

// 値は `parseQueryParams()` で検証し、不正なら 102 にする
const ListRolesQuerySchema = z.looseObject({
  where: z.string().optional().openapi({
    description:
      "検索条件の JSON。`users` と `roles` には、保存形式の値のほか Pointer も指定できる",
    example: '{"name":"editors"}',
  }),
  order: z.string().optional().openapi({ example: "-createdAt" }),
  limit: z.string().optional().openapi({ example: "100" }),
  skip: z.string().optional().openapi({ example: "0" }),
  count: z.string().optional().openapi({
    description: "`1` なら、条件に一致する件数を `count` で返す",
  }),
  ...selectionShape,
});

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
    500: errorResponse(1),
  },
});

const listRolesRoute = createRoute({
  method: "get",
  path: "/roles",
  summary: "グループの検索",
  description: "読み取り権限の無いグループは、結果にも件数にも含めない。",
  request: { query: ListRolesQuerySchema },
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
    500: errorResponse(1),
  },
});

/** シートを直接編集した行には型の合わない値もありうるため、検証せずに返す。 */
const toResponse = (row: CacheRow, options: ToParseObjectOptions) =>
  roleToParseObject(row, options) as z.output<typeof RoleSchema>;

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

/**
 * 読み取れる行だけに絞る条件を加える。件数とページングにも反映されるよう `postFilter` に置く。
 */
// TODO(T4-4): `aclReadFilterSql()` のマージ後、`executeQuery()` の `aclSql` に置き換える
function withReadFilter(
  compiled: CompiledWhere,
  principal: Principal,
): CompiledWhere {
  if (principal.isMaster) return compiled;
  const { postFilter } = compiled;
  return {
    ...compiled,
    // `executeQuery()` は `cache_rows` の全列を渡す
    postFilter: (row) =>
      canReadRole(row as CacheRow, principal) && (postFilter?.(row) ?? true),
  };
}

/** `/roles` 配下のルート（設計 §4.2）。 */
export const roles = new OpenAPIHono<ParseEnv>({
  defaultHook: handleValidation,
});

roles.openapi(createRoleRoute, async (c) => {
  const principal = await principalFromContext(c);
  const { ACL: bodyAcl, objectId, ...fields } = c.req.valid("json");
  assertNoReservedKeys(fields);
  const customId =
    objectId === undefined
      ? undefined
      : parseCustomObjectId(objectId, principal.isMaster);
  if (!principal.isMaster && (bodyAcl === undefined || bodyAcl === null)) {
    throw validationError("ACL is required.");
  }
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
    { allowAddColumn, ...(customId !== undefined && { objectId: customId }) },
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
  const params = parseQueryParams(c.req.valid("query"), {
    limitMax: await getConfig(ctx.db, c.env, "query_limit_max"),
  });
  // TODO(T5-8): `rewriteSubqueries()` を先に適用し、サブクエリに対応する
  const compiled = compileWhere(
    await rewriteRoleWhere(ctx, principal, params.where),
  );
  if (!(await ensureSheetCache(ctx, GROUPS_SHEET))) {
    return c.json({ results: [], ...(params.count && { count: 0 }) }, 200);
  }
  const { results, count } = await executeQuery(
    ctx.db,
    GROUPS_SHEET,
    { ...params, order: rewriteRoleOrder(params.order) },
    {
      aclSql: undefined,
      compiled: withReadFilter(compiled, principal),
    },
  );
  const { keys, excludeKeys } = params;
  return c.json(
    {
      results: results.map((row) => toResponse(row, { keys, excludeKeys })),
      ...(count !== undefined && { count }),
    },
    200,
  );
});

roles.openapi(getRoleRoute, async (c) => {
  const { objectId } = c.req.valid("param");
  const { row } = await requireRole(c, objectId, "read");
  const { keys, excludeKeys } = parseQueryParams(c.req.valid("query"), {
    limitMax: 1,
  });
  return c.json(toResponse(row, { keys, excludeKeys }), 200);
});

roles.openapi(updateRoleRoute, async (c) => {
  const { objectId } = c.req.valid("param");
  if (!isValidObjectId(objectId)) throw objectNotFound();
  await principalFromContext(c);
  const { ACL: bodyAcl, objectId: bodyId, ...fields } = c.req.valid("json");
  assertNoReservedKeys(fields);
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
