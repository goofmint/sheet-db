import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { html } from "hono/html";
import { getSecret, setConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import type { AppEnv } from "../env.ts";
import {
  handleValidation,
  logInternalError,
  toParseError,
} from "../errors/index.ts";
import {
  buildAuthorizationUrl,
  exchangeAuthorizationCode,
  GoogleAuthError,
} from "../google/index.ts";
import {
  consumeOAuthState,
  issueOAuthState,
  isValidSetupToken,
  SETUP_TOKEN_TTL_SECONDS,
} from "../setup/index.ts";
import { rateLimitByIp } from "../middleware/rate-limit.ts";
import { messagePage, page, setPageHeaders } from "../utils/html-page.ts";

const invalidTokenPage = () =>
  messagePage(
    "セットアップを続けられません",
    "リンクが正しくないか、有効期限が切れているか、セットアップが完了しています。CLI からもう一度セットアップを開始してください。",
  );

const oauthStartUrl = (token: string) =>
  `/setup/oauth/start?token=${encodeURIComponent(token)}`;

const retryLoginPage = (message: string, token: string) =>
  page(
    "Google のログインを完了できませんでした",
    html`<p>${message}</p>
      <p><a href="${oauthStartUrl(token)}">もう一度ログインする</a></p>`,
  );

const startPage = (token: string) =>
  page(
    "SheetDB のセットアップ",
    html`<ol>
        <li>Google でログインし、アクセスを許可する</li>
        <li>データを保存するスプレッドシートを選ぶ</li>
        <li>
          ファイルの保存先が Google Drive の場合は、保存先のフォルダを選ぶ
        </li>
      </ol>
      <p>
        <a href="${oauthStartUrl(token)}">Google でログイン</a>
      </p>`,
  );

const htmlResponse = (description: string) => ({
  description,
  content: { "text/html": { schema: z.string() } },
});

// `token` の欠落も、入力エラーではなく無効なリンクとして扱う
const TokenQuerySchema = z.object({ token: z.string().optional() });

const commonResponses = {
  410: htmlResponse("トークンが無効、期限切れ、またはセットアップ完了済み"),
  429: htmlResponse("リクエスト数が上限を超えた"),
  500: htmlResponse("内部エラー"),
};

const startRoute = createRoute({
  method: "get",
  path: "/setup",
  summary: "セットアップの開始画面",
  request: { query: TokenQuerySchema },
  responses: {
    200: htmlResponse("手順とログインのリンク"),
    ...commonResponses,
  },
});

const oauthStartRoute = createRoute({
  method: "get",
  path: "/setup/oauth/start",
  summary: "Google OAuth の開始",
  request: { query: TokenQuerySchema },
  responses: {
    302: { description: "Google の同意画面へのリダイレクト" },
    ...commonResponses,
  },
});

const oauthCallbackRoute = createRoute({
  method: "get",
  path: "/setup/oauth/callback",
  summary: "Google OAuth のコールバック",
  request: {
    query: z.object({
      state: z.string().optional(),
      code: z.string().optional(),
      error: z.string().optional(),
    }),
  },
  responses: {
    200: htmlResponse("リフレッシュトークンを保存した"),
    400: htmlResponse("ログインのやり直しが必要"),
    502: htmlResponse("Google から認可を得られない"),
    ...commonResponses,
  },
});

/** Google から戻ったときに、開始したブラウザとトークンを確かめるための Cookie。 */
const TOKEN_COOKIE = "sheetdb_setup";

/** 利用者がログインし直せば解決しうる失敗の説明。それ以外は設定の誤りとして扱う。 */
const RETRYABLE_AUTH_ERRORS: Partial<Record<GoogleAuthError["code"], string>> =
  {
    authorization_code_rejected:
      "ログインの有効期限が切れたか、すでに使用されています。",
    scope_not_granted:
      "Google Drive のファイルへのアクセスを許可してください。",
    refresh_token_missing: "Google から必要な認証情報を受け取れませんでした。",
    invalid_token_response: "Google から必要な認証情報を受け取れませんでした。",
    token_endpoint_unavailable:
      "Google に接続できませんでした。しばらくしてからお試しください。",
  };

/** Google Cloud のクライアントに登録しておくリダイレクト URI。 */
const redirectUriOf = (c: Context<AppEnv>) =>
  `${new URL(c.req.url).origin}/setup/oauth/callback`;

const isValid = (c: Context<AppEnv>, token: string) =>
  isValidSetupToken(createDb(c.env.DB), c.env, token);

/**
 * セットアップの画面（設計 §8.2）。ブラウザで開くためヘッダーによる認証はせず、
 * セットアップトークンで権限を確かめる。ベースパスの外に置く。
 */
export const setupPages = new OpenAPIHono<AppEnv>({
  defaultHook: handleValidation,
});

setupPages.onError((error, c) => {
  const { status } = toParseError(error);
  if (status >= 500) logInternalError(error);
  return c.html(
    messagePage(
      "処理できませんでした",
      status === 429
        ? "アクセスが集中しています。1 分ほど待ってから、もう一度お試しください。"
        : status >= 500
          ? "サーバーの設定を確認し、もう一度お試しください。"
          : "入力内容を確認してください。",
    ),
    status,
  );
});

// `/setup/*` は `/setup` にも一致する。両方に登録すると、1 リクエストを 2 回数えてしまう
setupPages.use("/setup/*", async (c, next) => {
  setPageHeaders(c);
  await next();
});
// 超過時のページにも共通のヘッダーが付くよう、後に登録する
setupPages.use("/setup/*", rateLimitByIp);

setupPages
  .openapi(startRoute, async (c) => {
    const { token = "" } = c.req.valid("query");
    if (!(await isValid(c, token))) return c.html(invalidTokenPage(), 410);
    return c.html(startPage(token), 200);
  })
  .openapi(oauthStartRoute, async (c) => {
    const { token = "" } = c.req.valid("query");
    if (!(await isValid(c, token))) return c.html(invalidTokenPage(), 410);
    const clientId = getSecret(c.env, "GOOGLE_CLIENT_ID");
    const state = await issueOAuthState(createDb(c.env.DB), c.env, token);
    setCookie(c, TOKEN_COOKIE, token, {
      path: "/setup",
      httpOnly: true,
      // Google からの遷移でも送られる必要があるため Strict にはしない
      sameSite: "Lax",
      secure: new URL(c.req.url).protocol === "https:",
      maxAge: SETUP_TOKEN_TTL_SECONDS,
    });
    return c.redirect(
      buildAuthorizationUrl({ clientId, redirectUri: redirectUriOf(c), state }),
      302,
    );
  })
  .openapi(oauthCallbackRoute, async (c) => {
    const token = getCookie(c, TOKEN_COOKIE) ?? "";
    if (!(await isValid(c, token))) return c.html(invalidTokenPage(), 410);
    const db = createDb(c.env.DB);
    const { state = "", code, error } = c.req.valid("query");
    if (!(await consumeOAuthState(db, state, token))) {
      return c.html(
        retryLoginPage("ログインの手順が正しくないか、中断されました。", token),
        400,
      );
    }
    if (code === undefined || error !== undefined) {
      return c.html(
        retryLoginPage("Google でアクセスが許可されませんでした。", token),
        400,
      );
    }
    try {
      const refreshToken = await exchangeAuthorizationCode({
        clientId: getSecret(c.env, "GOOGLE_CLIENT_ID"),
        clientSecret: getSecret(c.env, "GOOGLE_CLIENT_SECRET"),
        code,
        redirectUri: redirectUriOf(c),
      });
      await setConfig(db, c.env, "google_refresh_token", refreshToken);
    } catch (cause) {
      const message =
        cause instanceof GoogleAuthError && RETRYABLE_AUTH_ERRORS[cause.code];
      if (!message) throw cause;
      return c.html(retryLoginPage(message, token), 502);
    }
    // TODO(T9-9): スプレッドシートの選択画面へリダイレクトする
    return c.html(
      messagePage(
        "Google にログインしました",
        "スプレッドシートの選択はまだ利用できません。",
      ),
      200,
    );
  });
