import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { PARSE_ERROR_CODES } from "@sheetdb/shared";
import type { Context } from "hono";
import {
  aclToColumns,
  assertCan,
  mergeAclColumns,
  normalizeAcl,
  type Principal,
  principalFromContext,
  splitAclColumns,
  userToParseObject,
} from "../acl/index.ts";
import { revokeUserSessions } from "../auth/index.ts";
import { cacheContextFromHono, deleteCacheRow } from "../cache/index.ts";
import { assertOperationTargets, getSheetWriter } from "../do/index.ts";
import { emailAddressSchema } from "../email/mime.ts";
import { revokeUserEmailTokens } from "../email/tokens.ts";
import {
  errorResponse,
  handleValidation,
  invalidEmailAddress,
  invalidKeyName,
  objectNotFound,
  operationForbidden,
  ParseError,
  passwordMissing,
  sessionMissing,
  unsupportedService,
  usernameMissing,
} from "../errors/index.ts";
import type { Bindings } from "../env.ts";
import { MASTER_KEY_SECURITY } from "../middleware/master.ts";
import type { ParseEnv } from "../middleware/parse.ts";
import { SESSION_TOKEN_SECURITY } from "../middleware/session.ts";
import { isValidObjectId } from "../parse/index.ts";
import { includePointers } from "../query/index.ts";
import { getUser, USERS_SHEET, type UserValues } from "../users/index.ts";
import { updateUser } from "../users/update.ts";
import { assertNoReservedKeys } from "./_fields.ts";
import {
  fieldListSchema,
  findObjects,
  FindObjectsQuerySchema,
  FindResultSchema,
  operationResults,
  sheetNameOf,
} from "./classes.ts";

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
  include: fieldListSchema.openapi({
    type: "string",
    description:
      "展開する Pointer（カンマ区切り）。`manager.team` のように 3 段まで指定できる",
    example: "manager",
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
  429: errorResponse(155),
  500: errorResponse(1),
};

const listUsersRoute = createRoute({
  method: "get",
  path: "/users",
  summary: "ユーザーの一覧",
  description:
    "読み取り権限のあるユーザーだけを返す。マスターキーは ACL をバイパスする。`where` と `order` の `email` と `authData` は、マスターキー付きの場合だけ使える。",
  request: { query: FindObjectsQuerySchema },
  responses: {
    200: {
      description: "条件に一致したユーザー",
      content: {
        "application/json": {
          schema: FindResultSchema,
        },
      },
    },
    400: errorResponse(102, 103, 111, 209),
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
    400: errorResponse(102, 111, 209),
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

/** 本人のセッションかマスターキーが必要（`requireOwner()`）。 */
const ownerSecurity = [
  { [SESSION_TOKEN_SECURITY]: [] },
  { [MASTER_KEY_SECURITY]: [] },
];

const updateUserRoute = createRoute({
  method: "put",
  path: "/users/{objectId}",
  summary: "ユーザーの更新",
  security: ownerSecurity,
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
  security: ownerSecurity,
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
  operation: "read" | "update",
  principal: Principal,
): Promise<UserValues> {
  const user = await getUser(cacheContextFromHono(c), objectId);
  if (!user) throw objectNotFound();
  assertCan(splitAclColumns(user).acl, operation, principal);
  return user;
}

/** シートの行を空欄にする。既に無ければ false。 */
async function deleteUserRow(
  env: Bindings,
  objectId: string,
): Promise<boolean> {
  const writer = await getSheetWriter(env);
  try {
    await writer.deleteRow(USERS_SHEET, objectId);
    return true;
  } catch (error) {
    if (
      error instanceof ParseError &&
      error.code === PARSE_ERROR_CODES.ObjectNotFound
    ) {
      return false;
    }
    throw error;
  }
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
  .openapi(listUsersRoute, async (c) =>
    c.json(await findObjects(c, USERS_SHEET), 200),
  )
  .openapi(getUserRoute, async (c) => {
    const { objectId } = c.req.valid("param");
    if (!isValidObjectId(objectId)) throw objectNotFound();
    const principal = await principalFromContext(c);
    const user = await findPermittedUser(c, objectId, "read", principal);
    const { include = [], ...options } = c.req.valid("query");
    const object = userToParseObject(user, {
      ...options,
      forOwner: isOwnerOrMaster(principal, objectId),
    });
    await includePointers([object], include, {
      cacheCtx: cacheContextFromHono(c),
      principal,
      sheetNameOf,
    });
    return c.json(object, 200);
  })
  .openapi(updateUserRoute, async (c) => {
    const { objectId } = c.req.valid("param");
    const principal = await requireOwner(c, objectId);
    const { isMaster } = principal;

    const body = c.req.valid("json");
    const {
      username,
      password,
      email,
      ACL: bodyAcl,
      objectId: bodyId,
      ...fields
    } = body;
    assertNoReservedKeys(fields);
    assertOperationTargets(body);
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

    return c.json(
      {
        ...operationResults(fields, written),
        updatedAt: String(written.updatedAt),
      },
      200,
    );
  })
  .openapi(deleteUserRoute, async (c) => {
    const { objectId } = c.req.valid("param");
    const principal = await requireOwner(c, objectId);
    const ctx = cacheContextFromHono(c);
    const { db } = ctx;
    const user = await getUser(ctx, objectId);
    if (user) assertCan(splitAclColumns(user).acl, "delete", principal);

    // 失敗したときに、行を残したままやり直せるよう、先に失効させる
    await revokeUserSessions(db, objectId);
    const deleted =
      user !== undefined && (await deleteUserRow(c.env, objectId));
    // 途中で作られたセッションも消す。行が既に無くても行い、前回の後始末の失敗を再送で回復させる
    if (user) await deleteCacheRow(db, USERS_SHEET, objectId);
    await revokeUserSessions(db, objectId);
    await revokeUserEmailTokens(db, objectId);
    if (!deleted) throw objectNotFound();
    return c.json({}, 200);
  });
