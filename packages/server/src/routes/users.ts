import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { cacheContextFromHono } from "../cache/index.ts";
import { emailAddressSchema } from "../email/mime.ts";
import {
  errorResponse,
  handleValidation,
  invalidEmailAddress,
  operationForbidden,
  passwordMissing,
  usernameMissing,
} from "../errors/index.ts";
import { assertOperationTargets } from "../do/index.ts";
import type { ParseEnv } from "../middleware/parse.ts";
import { signInWithAuth0 } from "../users/auth0.ts";
import { signUp } from "../users/signup.ts";
import { assertNoReservedKeys, parseCustomObjectId } from "./_fields.ts";
import { UserSchema } from "./auth.ts";

// 欠落と空文字列は、142 ではなく Parse と同じ 200 / 201 にするため、ハンドラで検証する
const SignUpSchema = z
  .looseObject({
    username: z.string().optional().openapi({
      description: "ユーザー名（`authData` が無ければ必須、一意）",
      example: "alice",
    }),
    password: z
      .string()
      .optional()
      .openapi({ description: "パスワード（`authData` が無ければ必須）" }),
    email: z.string().nullish().openapi({
      description: "メールアドレス（任意、一意）",
      example: "alice@example.com",
    }),
    authData: z
      .record(z.string(), z.unknown())
      .nullish()
      .openapi({
        description:
          "Auth0 でログインする場合の `sub` と ID トークン。指定すると `username`、`password`、`email` は使わない",
        example: { auth0: { id: "auth0|<user>", id_token: "<jwt>" } },
      }),
    // 原子操作を通すと、書き込み時に空欄になって確認の要否の判定とずれる
    emailVerified: z.boolean().nullish().openapi({
      description: "メールを確認済みか。指定にはマスターキーが必要",
    }),
  })
  .openapi({
    description:
      "`username`、`password` と、任意の `email`、`ACL`、その他のフィールド。`createdAt` と `updatedAt` は無視する",
  });

const SignedUpSchema = z.object({
  objectId: z.string().openapi({ example: "Ed1nuqPvcm" }),
  createdAt: z.string().openapi({ example: "2026-12-28T00:00:00.000Z" }),
  username: z.string().optional().openapi({
    description: "`authData` で作成した場合に、割り当てたユーザー名",
    example: "auth0|<user>",
  }),
  sessionToken: z.string().optional().openapi({
    description: "セッショントークン。メールの確認が必要なユーザーには返さない",
    example: "r:<token>",
  }),
});

const signUpRoute = createRoute({
  method: "post",
  path: "/users",
  summary: "サインアップ、または Auth0 によるログイン",
  description:
    "`authData.auth0` があれば ID トークンを検証し、一致するユーザーがいれば 200 でログインする。いなければ、ユーザーを作成し、セッションを発行する。メールの確認が必要なユーザーには発行せず、`sessionToken` を返さない。`ACL` を指定しても、本人の read / write は常に付与する。`objectId` の指定にはマスターキーが必要。",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: SignUpSchema } },
    },
  },
  responses: {
    200: {
      description:
        "`authData` に一致した既存のユーザーと、発行したセッショントークン",
      content: { "application/json": { schema: UserSchema } },
    },
    201: {
      description:
        "作成したユーザーの ID と作成日時、発行したセッショントークン（メールの確認が不要な場合）",
      headers: z.object({
        Location: z.string().openapi({
          description: "作成したユーザーのパス",
          example: "/parse/users/Ed1nuqPvcm",
        }),
      }),
      content: { "application/json": { schema: SignedUpSchema } },
    },
    400: errorResponse(105, 111, 119, 125, 142, 200, 201, 202, 203, 252),
    403: errorResponse(119),
    404: errorResponse(101),
    415: errorResponse(142),
    429: errorResponse(155),
    500: errorResponse(1),
  },
});

/** `/users` 配下のルート。`/users/me` は auth.ts にある。 */
export const users = new OpenAPIHono<ParseEnv>({
  defaultHook: handleValidation,
}).openapi(signUpRoute, async (c) => {
  const body = c.req.valid("json");
  const {
    username,
    password,
    email,
    authData,
    ACL: bodyAcl,
    objectId,
    ...fields
  } = body;

  assertNoReservedKeys(fields);
  assertOperationTargets(body);
  const customId =
    objectId === undefined
      ? undefined
      : parseCustomObjectId(objectId, c.var.parse.isMaster);
  // 自分で確認済みにして、メールの確認を回避できないようにする
  if (typeof fields.emailVerified === "boolean" && !c.var.parse.isMaster) {
    throw operationForbidden(
      "Clients aren't allowed to manually update email verification.",
    );
  }

  const ctx = cacheContextFromHono(c);
  if (authData && Object.keys(authData).length > 0) {
    const result = await signInWithAuth0(ctx, c.env, authData, {
      bodyAcl,
      objectId: customId,
      fields,
    });
    if (!result.created) {
      return c.json(result.user as z.output<typeof UserSchema>, 200);
    }
    c.header("Location", `/users/${result.user.objectId}`);
    return c.json(SignedUpSchema.parse(result.user), 201);
  }

  if (!username) throw usernameMissing();
  if (!password) throw passwordMissing();
  if (email && !emailAddressSchema.safeParse(email).success) {
    throw invalidEmailAddress();
  }

  const created = await signUp(ctx, c.env, {
    username,
    password,
    email: email || undefined,
    bodyAcl,
    objectId: customId,
    fields,
  });
  c.header("Location", `/users/${created.objectId}`);
  return c.json(SignedUpSchema.parse(created), 201);
});
