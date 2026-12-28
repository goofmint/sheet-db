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
  splitAclColumns,
  userToParseObject,
} from "../acl/index.ts";
import { revokeUserSessions } from "../auth/index.ts";
import { cacheContextFromHono, ensureSheetCache } from "../cache/index.ts";
import { getConfig } from "../config/index.ts";
import { getSheetWriter } from "../do/index.ts";
import { emailAddressSchema } from "../email/mime.ts";
import { revokeUserEmailTokens } from "../email/tokens.ts";
import {
  errorResponse,
  handleValidation,
  invalidEmailAddress,
  invalidKeyName,
  objectNotFound,
  operationForbidden,
  passwordMissing,
  sessionMissing,
  unsupportedService,
  usernameMissing,
} from "../errors/index.ts";
import type { ParseEnv } from "../middleware/parse.ts";
import { isValidObjectId } from "../parse/index.ts";
import {
  assertSearchableUserWhere,
  compileWhere,
  executeQuery,
  parseQueryParams,
  rewriteSubqueries,
} from "../query/index.ts";
import { assertSheetName } from "../sheets/index.ts";
import { getUser, USERS_SHEET, type UserValues } from "../users/index.ts";
import { updateUser } from "../users/update.ts";
import { assertNoReservedKeys } from "./classes.ts";

// TODO(T3-10): classes.ts と重複する補助関数（sheetNameOf、fieldListSchema、
// operationResults）を共通のモジュールにまとめる

/** サブクエリのクラス名に対応するシート名を返す。使えない名前なら 103。 */
function sheetNameOf(className: string): string {
  if (className === "_User") return USERS_SHEET;
  if (className === "_Role") return "_Groups";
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

// 形式の誤りは 142 ではなく Parse と同じ 101 にするため、ハンドラで検証する
const UserParamsSchema = z.object({
  objectId: z.string().openapi({ example: "Ed1nuqPvcm" }),
});

const GetUserQuerySchema = z.object({
  keys: fieldListSchema.openapi({
    type: "string",
    description: "返すフィールド（カンマ区切り）",
    example: "username",
  }),
  excludeKeys: fieldListSchema.openapi({
    type: "string",
    description: "除くフィールド（カンマ区切り）。`keys` より優先する",
  }),
});

// 値の誤りは 142 ではなく 102 にするため、parseQueryParams() で検証する
const ListUsersQuerySchema = z.looseObject({
  where: z.string().optional().openapi({
    description:
      "検索条件（JSON）。`email` と `authData` はマスターキー付きの場合だけ使える",
    example: '{"username":"alice"}',
  }),
  order: z.string().optional().openapi({
    description: "並び順（カンマ区切り）。`-` を付けると降順",
    example: "-createdAt",
  }),
  limit: z.string().optional().openapi({ example: "100" }),
  skip: z.string().optional().openapi({ example: "0" }),
  count: z.string().optional().openapi({
    description: "`1` なら、条件に一致する件数も返す",
  }),
  keys: z.string().optional(),
  excludeKeys: z.string().optional(),
  // TODO(T5-4): Pointer の展開を実装する
  include: z.string().optional().openapi({
    description: "展開する Pointer（カンマ区切り）。未実装のため無視する",
  }),
});

const UserSchema = z.record(z.string(), z.unknown()).openapi({
  description:
    "ユーザー。`email` と `authData` は、本人とマスターキーにだけ返す",
  example: {
    objectId: "Ed1nuqPvcm",
    createdAt: "2026-12-28T00:00:00.000Z",
    updatedAt: "2026-12-28T00:00:00.000Z",
    username: "alice",
    ACL: { "*": { read: true } },
  },
});

const commonErrors = {
  403: errorResponse(119),
  500: errorResponse(1),
};

const listUsersRoute = createRoute({
  method: "get",
  path: "/users",
  summary: "ユーザーの一覧",
  description:
    "読み取り権限のあるユーザーだけを返す。マスターキーは ACL をバイパスする。",
  request: { query: ListUsersQuerySchema },
  responses: {
    200: {
      description: "条件に一致したユーザー",
      content: {
        "application/json": {
          schema: z.object({
            results: z.array(UserSchema),
            count: z.int().optional().openapi({
              description: "`skip` と `limit` を適用する前の件数",
            }),
          }),
        },
      },
    },
    400: errorResponse(102, 103, 209),
    ...commonErrors,
  },
});

const getUserRoute = createRoute({
  method: "get",
  path: "/users/{objectId}",
  summary: "ユーザーの取得",
  description: "読み取り権限が無い場合も、存在しない場合と同じ 101 を返す。",
  request: { params: UserParamsSchema, query: GetUserQuerySchema },
  responses: {
    200: {
      description: "取得したユーザー",
      content: { "application/json": { schema: UserSchema } },
    },
    400: errorResponse(209),
    404: errorResponse(101),
    ...commonErrors,
  },
});

const isDeleteOperation = (value: unknown) =>
  z.object({ __op: z.literal("Delete") }).safeParse(value).success;

// 空の username と password は、142 ではなく 200 / 201 にするため、ハンドラで検証する
const UpdateUserSchema = z
  .looseObject({
    username: z.string().nullish().openapi({ example: "alice" }),
    password: z.string().nullish().openapi({ description: "新しいパスワード" }),
    email: z
      .preprocess(
        (value) => (isDeleteOperation(value) ? null : value),
        z.string().nullable(),
      )
      .optional()
      .openapi({
        anyOf: [
          { type: "string" },
          { type: "null" },
          {
            type: "object",
            properties: { __op: { type: "string", enum: ["Delete"] } },
            required: ["__op"],
          },
        ],
        description:
          "メールアドレス。空文字列、`null`、`Delete` 操作なら削除する",
        example: "alice@example.com",
      }),
    // 原子操作を通すと、確認の要否の判定とずれる
    emailVerified: z.boolean().nullish().openapi({
      description:
        "メールを確認済みか。`null` なら空欄にする。指定にはマスターキーが必要",
    }),
  })
  .openapi({
    description:
      "変更するフィールドと、任意の `ACL`。その他のフィールドには原子操作（`__op`）も指定できる",
  });

const updateUserRoute = createRoute({
  method: "put",
  path: "/users/{objectId}",
  summary: "ユーザーの更新",
  description:
    "本人のセッションかマスターキーが必要。パスワードを変えると、このリクエストに使ったもの以外のセッションを失効させる。`authData` と `emailVerified` の指定にはマスターキーが必要。",
  request: {
    params: UserParamsSchema,
    body: {
      required: true,
      content: { "application/json": { schema: UpdateUserSchema } },
    },
  },
  responses: {
    200: {
      description: "更新日時と、原子操作を適用したフィールドの新しい値",
      content: {
        "application/json": {
          schema: z
            .object({
              updatedAt: z
                .string()
                .openapi({ example: "2026-12-28T00:00:00.000Z" }),
            })
            .catchall(z.unknown()),
        },
      },
    },
    400: errorResponse(
      105,
      111,
      119,
      125,
      142,
      200,
      201,
      202,
      203,
      206,
      209,
      252,
    ),
    404: errorResponse(101),
    415: errorResponse(142),
    ...commonErrors,
  },
});

const deleteUserRoute = createRoute({
  method: "delete",
  path: "/users/{objectId}",
  summary: "ユーザーの削除",
  description:
    "本人のセッションかマスターキーが必要。ユーザーの全セッションも失効させる。",
  request: { params: UserParamsSchema },
  responses: {
    200: {
      description: "削除した。本文は空のオブジェクト",
      content: { "application/json": { schema: z.strictObject({}) } },
    },
    400: errorResponse(206, 209),
    404: errorResponse(101),
    ...commonErrors,
  },
});

const isOwnerOrMaster = (principal: Principal, objectId: string) =>
  principal.isMaster || principal.userObjectId === objectId;

/**
 * 更新・削除できる主体かを確かめる。本人でもマスターキーでもなければ、ACL で許可されていても
 * 206 とする（Parse 準拠）。ユーザーの有無を明かさないよう、行を探す前に呼ぶ。
 */
async function requireOwner(
  c: Context<ParseEnv>,
  objectId: string,
): Promise<Principal> {
  if (!isValidObjectId(objectId)) throw objectNotFound();
  const principal = await principalFromContext(c);
  if (!isOwnerOrMaster(principal, objectId)) {
    throw sessionMissing(`Cannot modify user ${objectId}.`);
  }
  return principal;
}

/** 操作の権限があるユーザーの行を返す。存在しない場合も、権限が無い場合も 101。 */
async function findPermittedUser(
  c: Context<ParseEnv>,
  objectId: string,
  operation: "read" | "update" | "delete",
  principal: Principal,
): Promise<UserValues> {
  const user = await getUser(cacheContextFromHono(c), objectId);
  if (!user) throw objectNotFound();
  assertCan(splitAclColumns(user).acl, operation, principal);
  return user;
}

/** 送られた ACL を ACL カラムにする。本人が自分の権限を失う指定はできない（Parse 準拠）。 */
function toAclColumns(input: unknown, objectId: string, isMaster: boolean) {
  const acl = normalizeAcl(input);
  return aclToColumns(
    isMaster ? acl : { ...acl, [objectId]: { read: true, write: true } },
  );
}

/** `/users` の一覧と、`/users/:objectId` のルート。`/users/me` は auth.ts にある。 */
export const usersCrud = new OpenAPIHono<ParseEnv>({
  defaultHook: handleValidation,
})
  .openapi(listUsersRoute, async (c) => {
    // TODO(T3-10): T5-8 の findObjects(c, USERS_SHEET) に置き換える
    const principal = await principalFromContext(c);
    const ctx = cacheContextFromHono(c);
    const limitMax = await getConfig(ctx.db, c.env, "query_limit_max");
    const params = parseQueryParams(c.req.valid("query"), { limitMax });
    if (!principal.isMaster) {
      assertSearchableUserWhere(params.where);
      // 並び順からも値を推測できるため、同じ制限をかける
      assertSearchableUserWhere(
        Object.fromEntries(params.order.map(({ field }) => [field.name, null])),
      );
    }

    const aclSql = aclReadFilterSql(principal);
    const compiled = compileWhere(
      await rewriteSubqueries(params.where, {
        cacheCtx: ctx,
        sheetNameOf,
        aclSqlFor: () => aclSql,
        limitMax,
      }),
    );
    if (!(await ensureSheetCache(ctx, USERS_SHEET))) {
      return c.json({ results: [], ...(params.count && { count: 0 }) }, 200);
    }
    const { results, count } = await executeQuery(ctx.db, USERS_SHEET, params, {
      aclSql,
      compiled,
    });
    const { keys, excludeKeys } = params;
    return c.json(
      {
        results: results.map((row) =>
          userToParseObject(fromCacheRow(row), {
            keys,
            excludeKeys,
            forOwner: isOwnerOrMaster(principal, row.objectId),
          }),
        ),
        ...(count !== undefined && { count }),
      },
      200,
    );
  })
  .openapi(getUserRoute, async (c) => {
    const { objectId } = c.req.valid("param");
    if (!isValidObjectId(objectId)) throw objectNotFound();
    const principal = await principalFromContext(c);
    const user = await findPermittedUser(c, objectId, "read", principal);
    return c.json(
      userToParseObject(user, {
        ...c.req.valid("query"),
        forOwner: isOwnerOrMaster(principal, objectId),
      }),
      200,
    );
  })
  .openapi(updateUserRoute, async (c) => {
    const { objectId } = c.req.valid("param");
    const principal = await requireOwner(c, objectId);
    const { isMaster } = principal;

    const {
      username,
      password,
      email,
      ACL: bodyAcl,
      objectId: bodyId,
      ...fields
    } = c.req.valid("json");
    assertNoReservedKeys(fields);
    if (bodyId !== undefined && bodyId !== objectId) {
      throw invalidKeyName("objectId cannot be changed.");
    }
    // 検証していない外部アカウントを結び付けられないようにする
    if (Object.hasOwn(fields, "authData") && !isMaster) {
      throw unsupportedService();
    }
    // 自分で確認済みにして、メールの確認を回避できないようにする
    if (fields.emailVerified !== undefined && !isMaster) {
      throw operationForbidden(
        "Clients aren't allowed to manually update email verification.",
      );
    }
    if (username === null || username === "") throw usernameMissing();
    if (password === null || password === "") throw passwordMissing();
    if (email && !emailAddressSchema.safeParse(email).success) {
      throw invalidEmailAddress();
    }

    const user = await findPermittedUser(c, objectId, "update", principal);
    const written = await updateUser(
      cacheContextFromHono(c),
      c.env,
      user,
      {
        username,
        password,
        email: email === "" ? null : email,
        // 作成時と同じく、null は指定なしとして扱う
        fields:
          bodyAcl === undefined || bodyAcl === null
            ? fields
            : mergeAclColumns(
                fields,
                toAclColumns(bodyAcl, objectId, isMaster),
              ),
      },
      { keepSessionToken: isMaster ? undefined : c.var.parse.sessionToken },
    );

    const operated = Object.entries(fields).filter(
      ([name, value]) =>
        typeof value === "object" &&
        value !== null &&
        "__op" in value &&
        Object.hasOwn(written, name),
    );
    return c.json(
      {
        ...Object.fromEntries(operated.map(([name]) => [name, written[name]])),
        updatedAt: String(written.updatedAt),
      },
      200,
    );
  })
  .openapi(deleteUserRoute, async (c) => {
    const { objectId } = c.req.valid("param");
    const principal = await requireOwner(c, objectId);
    await findPermittedUser(c, objectId, "delete", principal);

    const writer = await getSheetWriter(c.env);
    const { db } = cacheContextFromHono(c);
    // 行を消した後の失敗は、再送しても 101 になり回復できないため、先に失効させる
    await revokeUserSessions(db, objectId);
    await writer.deleteRow(USERS_SHEET, objectId);
    // 削除の途中に作られたものも消す
    await revokeUserSessions(db, objectId);
    await revokeUserEmailTokens(db, objectId);
    return c.json({}, 200);
  });
