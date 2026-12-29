import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import {
  createSession,
  getSession,
  parsePasswordHash,
  revokeSession,
  verifyPassword,
  type Session,
} from "../auth/index.ts";
import { cacheContextFromHono } from "../cache/index.ts";
import { getConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import {
  emailNotFound,
  errorResponse,
  handleValidation,
  invalidSessionToken,
  objectNotFound,
  passwordMissing,
  sessionMissing,
  usernameMissing,
} from "../errors/index.ts";
import type { ParseEnv } from "../middleware/parse.ts";
import {
  requireSession,
  SESSION_TOKEN_SECURITY,
} from "../middleware/session.ts";
import {
  findUser,
  getUser,
  type UserIdentifier,
  userWithSessionToken,
} from "../users/index.ts";

/**
 * 照合できるハッシュが無いときに使う、どのパスワードとも一致しない値。
 * 計算量を揃え、応答時間からユーザーの有無を推測できないようにする。
 */
const DUMMY_PASSWORD_HASH = `pbkdf2-sha256$100000$${"A".repeat(22)}==$${"A".repeat(43)}=`;

// 欠落と空文字列は、142 ではなく Parse と同じ 200 / 201 にするため、ハンドラで検証する
const LoginSchema = z.object({
  username: z.string().optional().openapi({
    description: "ユーザー名。`email` を指定すれば省略できる",
    example: "alice",
  }),
  email: z.string().optional().openapi({
    description: "メールアドレス。`username` の代わりに使える",
    example: "alice@example.com",
  }),
  password: z
    .string()
    .optional()
    .openapi({ description: "パスワード（必須）" }),
});
type LoginInput = z.output<typeof LoginSchema>;

const SessionTokenSchema = z.string().openapi({
  description: "セッショントークン",
  example: "r:<token>",
});

export const UserSchema = z
  .looseObject({
    objectId: z.string(),
    createdAt: z.string().optional(),
    updatedAt: z.string().optional(),
    username: z.string().optional(),
    email: z.string().optional(),
    sessionToken: SessionTokenSchema,
  })
  .openapi({
    description: "本人向けのユーザー情報。パスワードのハッシュは含まない",
  });

const CurrentSessionSchema = z.object({
  sessionToken: SessionTokenSchema,
  user: z.object({
    __type: z.literal("Pointer"),
    className: z.literal("_User"),
    objectId: z.string(),
  }),
  createdAt: z.string().openapi({ example: "2026-12-28T00:00:00.000Z" }),
  expiresAt: z.object({
    __type: z.literal("Date"),
    iso: z.string().openapi({ example: "2027-12-28T00:00:00.000Z" }),
  }),
  restricted: z.literal(false),
});

const userResponse = (description: string) => ({
  description,
  content: { "application/json": { schema: UserSchema } },
});

const loginResponses = {
  200: userResponse("ログインしたユーザーと、発行したセッショントークン"),
  400: errorResponse(111, 142, 200, 201, 205),
  403: errorResponse(119),
  404: errorResponse(101),
  429: errorResponse(155),
  500: errorResponse(1),
};

const sessionErrors = {
  400: errorResponse(206, 209),
  403: errorResponse(119),
  429: errorResponse(155),
  500: errorResponse(1),
};

const loginDescription =
  "ユーザーが存在しない場合も、パスワードが違う場合と同じ 101 を返す。";

const loginByQueryRoute = createRoute({
  method: "get",
  path: "/login",
  summary: "ログイン（クエリ文字列）",
  description: `${loginDescription}パスワードが URL に残るため、POST を推奨する。`,
  request: { query: LoginSchema },
  responses: loginResponses,
});

const loginByBodyRoute = createRoute({
  method: "post",
  path: "/login",
  summary: "ログイン",
  description: loginDescription,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: LoginSchema } },
    },
  },
  responses: loginResponses,
});

const logoutRoute = createRoute({
  method: "post",
  path: "/logout",
  summary: "ログアウト",
  security: [{ [SESSION_TOKEN_SECURITY]: [] }],
  description: "`X-Parse-Session-Token` のセッションだけを失効させる。",
  responses: {
    200: {
      description: "失効した",
      content: { "application/json": { schema: z.object({}) } },
    },
    ...sessionErrors,
  },
});

const currentUserRoute = createRoute({
  method: "get",
  path: "/users/me",
  summary: "セッションのユーザー",
  security: [{ [SESSION_TOKEN_SECURITY]: [] }],
  responses: {
    200: userResponse("`X-Parse-Session-Token` のユーザー"),
    ...sessionErrors,
  },
});

const currentSessionRoute = createRoute({
  method: "get",
  path: "/sessions/me",
  summary: "現在のセッション",
  security: [{ [SESSION_TOKEN_SECURITY]: [] }],
  description: "セッションは `objectId` を持たないため、応答にも含めない。",
  responses: {
    200: {
      description: "`X-Parse-Session-Token` のセッション",
      content: { "application/json": { schema: CurrentSessionSchema } },
    },
    ...sessionErrors,
  },
});

/** 検索に使う項目を取り出す。空文字列は指定なしとして扱い、どちらも無ければ 200。 */
function identifierOf({ username, email }: LoginInput): UserIdentifier {
  if (username) return { username, email: email || undefined };
  if (email) return { email };
  throw usernameMissing("username/email is required.");
}

/** 認証情報を照合してセッションを発行し、応答の本文を返す。 */
async function login(c: Context<ParseEnv>, input: LoginInput) {
  const identifier = identifierOf(input);
  if (!input.password) throw passwordMissing();

  const ctx = cacheContextFromHono(c);
  const { db, env } = ctx;
  const user = await findUser(ctx, identifier);
  const stored = user?._password_hash;
  const usable = typeof stored === "string" && parsePasswordHash(stored);
  const { ok } = await verifyPassword(
    input.password,
    usable ? stored : DUMMY_PASSWORD_HASH,
  );
  if (!user || !usable || !ok) {
    throw objectNotFound("Invalid username/password.");
  }

  // 正しいパスワードを知らない相手に確認状況を教えないよう、照合の後に調べる
  if (
    user.emailVerified === false &&
    (await getConfig(db, env, "verify_user_emails"))
  ) {
    throw emailNotFound("User email is not verified.");
  }

  const { token } = await createSession(db, {
    userObjectId: user.objectId,
    ttlSeconds: await getConfig(db, env, "session_ttl_seconds"),
  });
  // 照合の後にパスワードの変更か削除が済んでいれば、その失効処理から漏れている
  const latest = await getUser(ctx, user.objectId);
  if (latest?._password_hash !== stored) {
    await revokeSession(db, token);
    throw objectNotFound("Invalid username/password.");
  }
  return userWithSessionToken(user, token) as z.output<typeof UserSchema>;
}

/**
 * 送られたトークンのセッションを返す。無ければ 206、無効なら 209。
 * ここのルートはトークンで対象を決めるため、マスターキーがあっても検証する。
 */
async function currentSession(
  c: Context<ParseEnv>,
): Promise<{ token: string; session: Session }> {
  const token = c.var.parse.sessionToken;
  if (!token) throw sessionMissing();
  const session =
    (await requireSession(c)) ?? (await getSession(createDb(c.env.DB), token));
  if (!session) throw invalidSessionToken();
  return { token, session };
}

const isoOf = (unixSeconds: number) =>
  new Date(unixSeconds * 1000).toISOString();

/** ログインと、現在のセッションに関するルート（設計 §4.2、§6.1）。 */
export const auth = new OpenAPIHono<ParseEnv>({
  defaultHook: handleValidation,
})
  .openapi(loginByQueryRoute, async (c) =>
    c.json(await login(c, c.req.valid("query")), 200),
  )
  .openapi(loginByBodyRoute, async (c) =>
    c.json(await login(c, c.req.valid("json")), 200),
  )
  .openapi(logoutRoute, async (c) => {
    const { token } = await currentSession(c);
    await revokeSession(createDb(c.env.DB), token);
    return c.json({}, 200);
  })
  .openapi(currentUserRoute, async (c) => {
    const { token, session } = await currentSession(c);
    const user = await getUser(cacheContextFromHono(c), session.userObjectId);
    // 削除されたユーザーのセッションは無効として扱う
    if (!user) throw invalidSessionToken();
    return c.json(
      userWithSessionToken(user, token) as z.output<typeof UserSchema>,
      200,
    );
  })
  .openapi(currentSessionRoute, async (c) => {
    const { token, session } = await currentSession(c);
    return c.json(
      {
        sessionToken: token,
        user: {
          __type: "Pointer" as const,
          className: "_User" as const,
          objectId: session.userObjectId,
        },
        createdAt: isoOf(session.createdAt),
        expiresAt: { __type: "Date" as const, iso: isoOf(session.expiresAt) },
        restricted: false as const,
      },
      200,
    );
  });
