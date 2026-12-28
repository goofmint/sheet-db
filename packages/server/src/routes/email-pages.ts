import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { PARSE_ERROR_CODES } from "@sheetdb/shared";
import { html } from "hono/html";
import { hashPassword, revokeUserSessions } from "../auth/index.ts";
import {
  cacheContextFromHono,
  ensureSheetCache,
  getCacheRow,
  invalidateCacheRow,
} from "../cache/index.ts";
import { getSecret } from "../config/index.ts";
import { createDb, type Db } from "../db/index.ts";
import { getSheetWriter } from "../do/index.ts";
// index.ts は送信用の cloudflare:email も読み込むため、必要なモジュールだけを読み込む
import {
  consumeEmailToken,
  getEmailToken,
  revokeUserEmailTokens,
} from "../email/tokens.ts";
import type { Bindings } from "../env.ts";
import {
  handleValidation,
  logInternalError,
  ParseError,
  toParseError,
} from "../errors/index.ts";
import type { ParseEnv } from "../middleware/parse.ts";
import { USERS_SHEET } from "../users/index.ts";

/** 再設定フォームで受け付けるパスワードの最小の長さ。 */
export const MIN_RESET_PASSWORD_LENGTH = 8;

/** 差し込む値は `html` がエスケープする。 */
const page = (title: string, body: unknown) =>
  html`<!doctype html>
    <html lang="ja">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>${title}</title>
      </head>
      <body>
        <h1>${title}</h1>
        ${body}
      </body>
    </html>`;

const messagePage = (title: string, message: string) =>
  page(title, html`<p>${message}</p>`);

const invalidLinkPage = () =>
  messagePage(
    "リンクが無効です",
    "リンクが正しくないか、有効期限が切れているか、使用済みです。もう一度メールの送信を依頼してください。",
  );

// 送信先は相対パスで書き、ベースパスを保ったままトークンを URL から外す
const resetFormPage = (token: string, error?: string) =>
  page(
    "パスワードの再設定",
    html`${error === undefined ? "" : html`<p role="alert">${error}</p>`}
      <form method="post" action="request_password_reset">
        <input type="hidden" name="token" value="${token}" />
        <p>
          <label
            >新しいパスワード（${MIN_RESET_PASSWORD_LENGTH} 文字以上）
            <input
              type="password"
              name="new_password"
              autocomplete="new-password"
              minlength="${MIN_RESET_PASSWORD_LENGTH}"
              required
          /></label>
        </p>
        <p><button type="submit">設定する</button></p>
      </form>`,
  );

const PAGE_HEADERS = {
  "Content-Security-Policy":
    "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "Cache-Control": "no-store",
  // トークンを含む URL を外部に送らない
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

const AppParamsSchema = z.object({
  appId: z.string().openapi({ description: "Application ID" }),
});
// `token` の欠落も、入力エラーではなく無効なリンクとして扱う
const TokenQuerySchema = z.object({
  token: z.string().optional().openapi({
    description: "メールのリンクに含まれるトークン",
  }),
});
const ResetFormSchema = z.object({
  token: z.string().optional().openapi({
    description: "メールのリンクに含まれるトークン",
  }),
  new_password: z.string().openapi({
    description: `新しいパスワード（${MIN_RESET_PASSWORD_LENGTH} 文字以上）`,
  }),
});

const htmlResponse = (description: string) => ({
  description,
  content: { "text/html": { schema: z.string() } },
});
const commonResponses = {
  410: htmlResponse("リンクが無効、期限切れ、または使用済み"),
  500: htmlResponse("内部エラー"),
};

const resetFormRoute = createRoute({
  method: "get",
  path: "/apps/{appId}/request_password_reset",
  summary: "パスワード再設定フォーム",
  description: "メールのリンク先。トークンは消費しない。",
  request: { params: AppParamsSchema, query: TokenQuerySchema },
  responses: {
    200: htmlResponse("新しいパスワードの入力フォーム"),
    ...commonResponses,
  },
});

const resetRoute = createRoute({
  method: "post",
  path: "/apps/{appId}/request_password_reset",
  summary: "パスワードの再設定",
  description:
    "パスワードを変更し、ユーザーの全セッションを失効させる。パスワードが短すぎる場合はトークンを消費しない。",
  request: {
    params: AppParamsSchema,
    body: {
      required: true,
      content: {
        "application/x-www-form-urlencoded": { schema: ResetFormSchema },
      },
    },
  },
  responses: {
    200: htmlResponse("変更した"),
    400: htmlResponse("入力が不正"),
    ...commonResponses,
  },
});

const verifyEmailRoute = createRoute({
  method: "get",
  path: "/apps/{appId}/verify_email",
  summary: "メールアドレスの確認",
  description: "メールのリンク先。`emailVerified` を true にする。",
  request: { params: AppParamsSchema, query: TokenQuerySchema },
  responses: { 200: htmlResponse("確認した"), ...commonResponses },
});

const isOwnApp = (env: Bindings, appId: string) =>
  appId === getSecret(env, "APPLICATION_ID");

/**
 * ユーザーの行を更新する。トークンの発行後に削除されたか、
 * `expected` の値が変わっていれば、更新せずに false を返す。
 */
async function updateUser(
  env: Bindings,
  objectId: string,
  changes: Record<string, unknown>,
  expected: Record<string, string> = {},
): Promise<boolean> {
  const writer = await getSheetWriter(env);
  try {
    await writer.updateRow(USERS_SHEET, objectId, changes, {
      allowAddColumn: false,
      expected,
    });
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

/**
 * 書き込みはキャッシュへの反映に失敗しても成功になる。その場合に古いパスワードで
 * ログインできないよう、古い行をキャッシュから除いて取得し直させる。
 */
async function ensurePasswordCached(
  db: Db,
  objectId: string,
  passwordHash: string,
): Promise<void> {
  const row = await getCacheRow(db, USERS_SHEET, objectId);
  // 行が無くても、進行中の再取得が古い行を保存しうる
  if (row?.data._password_hash !== passwordHash) {
    await invalidateCacheRow(db, USERS_SHEET, objectId);
  }
}

/**
 * メールのリンク先になる HTML ページ（設計 §6.3）。ブラウザはヘッダーを送れないため
 * `parseAuth` より前に登録し、App ID はパスで、権限はトークンで確かめる。
 */
export const emailPages = new OpenAPIHono<ParseEnv>({
  defaultHook: handleValidation,
});

emailPages.onError((error, c) => {
  const { code, status } = toParseError(error);
  if (code === PARSE_ERROR_CODES.InternalServerError) logInternalError(error);
  return c.html(
    messagePage(
      "処理できませんでした",
      status >= 500
        ? "しばらくしてから、もう一度メールの送信を依頼してください。"
        : "入力内容を確認してください。",
    ),
    status,
  );
});

emailPages.use("/apps/*", async (c, next) => {
  for (const [name, value] of Object.entries(PAGE_HEADERS)) {
    c.header(name, value);
  }
  await next();
});

emailPages
  .openapi(resetFormRoute, async (c) => {
    const { token = "" } = c.req.valid("query");
    const valid =
      isOwnApp(c.env, c.req.valid("param").appId) &&
      (await getEmailToken(createDb(c.env.DB), token, "reset"));
    if (!valid) return c.html(invalidLinkPage(), 410);
    return c.html(resetFormPage(token), 200);
  })
  .openapi(resetRoute, async (c) => {
    const { token = "", new_password: password } = c.req.valid("form");
    const db = createDb(c.env.DB);
    const valid =
      isOwnApp(c.env, c.req.valid("param").appId) &&
      (await getEmailToken(db, token, "reset"));
    if (!valid) return c.html(invalidLinkPage(), 410);
    // 入力し直せるよう、トークンを消費する前に検証する
    if (password.length < MIN_RESET_PASSWORD_LENGTH) {
      const message = `パスワードは ${MIN_RESET_PASSWORD_LENGTH} 文字以上にしてください。`;
      return c.html(resetFormPage(token, message), 400);
    }
    const passwordHash = await hashPassword(password);
    // 未取得のシートの初回の取得は、書き込みと競合しても古い内容を期限切れとして保存する。
    // 取得済みにしておき、競合した取得が取り消されるようにする
    await ensureSheetCache(cacheContextFromHono(c), USERS_SHEET);
    // 失敗しても同じリンクでやり直せるよう、トークンを消費する前に失効させる
    await revokeUserSessions(db, valid.userObjectId);

    // 同時に送信されても、成功するのは 1 回だけ
    const owner = await consumeEmailToken(db, token, "reset");
    if (
      !owner ||
      !(await updateUser(c.env, owner.userObjectId, {
        _password_hash: passwordHash,
      }))
    ) {
      return c.html(invalidLinkPage(), 410);
    }
    await ensurePasswordCached(db, owner.userObjectId, passwordHash);
    // 変更の途中に古いパスワードで作られたセッションも消すため、もう一度失効させる
    await revokeUserSessions(db, owner.userObjectId);
    await revokeUserEmailTokens(db, owner.userObjectId, "reset");
    return c.html(
      messagePage(
        "パスワードを変更しました",
        "新しいパスワードでログインしてください。",
      ),
      200,
    );
  })
  .openapi(verifyEmailRoute, async (c) => {
    const { token = "" } = c.req.valid("query");
    const owner =
      isOwnApp(c.env, c.req.valid("param").appId) &&
      (await consumeEmailToken(createDb(c.env.DB), token, "verify"));
    // 変更前のアドレスに送ったリンクで、新しいアドレスを確認済みにしない
    if (
      !owner ||
      owner.email === undefined ||
      !(await updateUser(
        c.env,
        owner.userObjectId,
        { emailVerified: true },
        { email: owner.email },
      ))
    ) {
      return c.html(invalidLinkPage(), 410);
    }
    return c.html(
      messagePage(
        "メールアドレスを確認しました",
        "このページを閉じて、アプリに戻ってください。",
      ),
      200,
    );
  });
