import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { PARSE_ERROR_CODES } from "@sheetdb/shared";
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { html } from "hono/html";
import { invalidateSheetCache } from "../cache/index.ts";
import {
  getConfig,
  getConfigs,
  getSecret,
  setConfig,
} from "../config/index.ts";
import { createDb } from "../db/index.ts";
import { prepareDefaultSheets } from "../do/index.ts";
import type { AppEnv } from "../env.ts";
import {
  handleValidation,
  logInternalError,
  toParseError,
} from "../errors/index.ts";
import {
  buildAuthorizationUrl,
  exchangeAuthorizationCode,
  getGoogleTokenProviderFromEnv,
  GoogleAuthError,
  type GoogleTokenProvider,
} from "../google/index.ts";
import {
  consumeOAuthState,
  finishSetup,
  issueOAuthState,
  isValidSetupToken,
  isWritableFolder,
  pickerContentSecurityPolicy,
  pickerPage,
  type PickerTarget,
  SETUP_TOKEN_TTL_SECONDS,
} from "../setup/index.ts";
import { rateLimitByIp } from "../middleware/rate-limit.ts";
import { createSheetsClient, SheetsApiError } from "../sheets/index.ts";
import { cryptoRandomBytes } from "../parse/index.ts";
import { toBase64 } from "../encoding/base64.ts";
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
    303: { description: "スプレッドシートの選択画面へのリダイレクト" },
    400: htmlResponse("ログインのやり直しが必要"),
    502: htmlResponse("Google から認可を得られない"),
    ...commonResponses,
  },
});

const pickerRoute = createRoute({
  method: "get",
  path: "/setup/picker",
  summary: "スプレッドシートまたは保存先フォルダの選択画面",
  description: "Google へのログインの後に開く。トークンは Cookie で受け取る。",
  request: {
    query: z.object({
      target: z.enum(["spreadsheet", "folder"]).default("spreadsheet"),
    }),
  },
  responses: {
    200: htmlResponse("Google Picker を開く画面"),
    400: htmlResponse("Google へのログインが必要"),
    ...commonResponses,
  },
});

// Google のファイル ID に使われる文字だけを受け付ける
const FileIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);

const selectRoute = createRoute({
  method: "post",
  path: "/setup/select",
  summary: "選択したスプレッドシートまたは保存先フォルダの保存",
  description: "`spreadsheetId` と `folderId` のどちらか一方を送る。",
  request: {
    body: {
      required: true,
      content: {
        "application/x-www-form-urlencoded": {
          schema: z
            .object({
              token: z.string().optional(),
              spreadsheetId: FileIdSchema.optional(),
              folderId: FileIdSchema.optional(),
            })
            .refine(
              ({ spreadsheetId, folderId }) =>
                (spreadsheetId === undefined) !== (folderId === undefined),
              "spreadsheetId or folderId is required",
            ),
        },
      },
    },
  },
  responses: {
    200: htmlResponse("保存し、セットアップを完了した"),
    303: { description: "保存先フォルダの選択画面へのリダイレクト" },
    400: htmlResponse("選択したファイルを使えない"),
    ...commonResponses,
  },
});

/** Google から戻ったときに、セットアップトークンを確かめるための Cookie。 */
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

/** 選んだファイルを使えないときに、選び直してもらう失敗。 */
const UNUSABLE_SPREADSHEET = new Set<SheetsApiError["reason"]>([
  "permission_denied",
  "not_found",
  "invalid_request",
]);

const pickerUrl = (target: PickerTarget) => `/setup/picker?target=${target}`;

const unusableFilePage = (target: PickerTarget) =>
  page(
    "選択したファイルを使えません",
    html`<p>
        編集できるファイルか確認してください。繰り返し失敗する場合は、OAuth
        クライアントと同じ Google Cloud プロジェクトで Google Picker API、Google
        Sheets API、Google Drive API が有効か確認してください。
      </p>
      <p><a href="${pickerUrl(target)}">もう一度選ぶ</a></p>`,
  );

/** Picker に必ず渡す設定（設計 §8.2）。 */
const missingPickerConfigPage = (keys: readonly string[]) =>
  messagePage(
    "Google Picker の設定が不足しています",
    `設定 ${keys.join(", ")} がありません。CLI で設定してから、このページを再読み込みしてください。`,
  );

const preparationFailedPage = (message: string) =>
  page(
    "既定シートを準備できませんでした",
    html`<p>${message}</p>
      <p><a href="${pickerUrl("spreadsheet")}">選択からやり直す</a></p>`,
  );

/** スプレッドシートを読めるか。Google の障害など、選び直しで解決しない失敗は投げる。 */
async function canOpenSpreadsheet(
  tokenProvider: GoogleTokenProvider,
  spreadsheetId: string,
): Promise<boolean> {
  try {
    await createSheetsClient({
      spreadsheetId,
      tokenProvider,
    }).getSpreadsheetMeta();
    return true;
  } catch (error) {
    if (
      error instanceof SheetsApiError &&
      UNUSABLE_SPREADSHEET.has(error.reason)
    ) {
      return false;
    }
    throw error;
  }
}

/**
 * 既定シートを用意し、セットアップを完了する。途中で失敗してもトークンは残るため、
 * 期限内ならやり直せる。用意済みのシートとカラムは変更されない。
 */
async function complete(c: Context<AppEnv>, token: string) {
  const db = createDb(c.env.DB);
  const { spreadsheet_id: spreadsheetId } = await getConfigs(db, c.env, [
    "spreadsheet_id",
  ]);
  // フォルダだけが送られた場合など、選んでいなければ先に選んでもらう
  if (spreadsheetId === undefined) {
    return c.redirect(pickerUrl("spreadsheet"), 303);
  }
  const outcome = await prepareDefaultSheets(c.env, spreadsheetId);
  if (!outcome.ok) {
    // 閲覧だけできるスプレッドシートは、ここで初めて失敗する
    if (outcome.reason && UNUSABLE_SPREADSHEET.has(outcome.reason)) {
      return c.html(unusableFilePage("spreadsheet"), 400);
    }
    return outcome.error.code === PARSE_ERROR_CODES.InternalServerError
      ? c.html(
          preparationFailedPage("しばらくしてから、もう一度お試しください。"),
          500,
        )
      : c.html(
          preparationFailedPage(
            `スプレッドシートの内容を確認してください（${outcome.error.error}）`,
          ),
          400,
        );
  }
  // 準備の途中に読まれた、見出しの無い内容を残さない
  await invalidateSheetCache(db);
  if (!(await finishSetup(db, { token, spreadsheetId })))
    return c.html(invalidTokenPage(), 410);
  deleteCookie(c, TOKEN_COOKIE, { path: "/setup" });
  return c.html(
    messagePage(
      "セットアップが完了しました",
      "このページを閉じて、CLI に戻ってください。",
    ),
    200,
  );
}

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
    return c.redirect(pickerUrl("spreadsheet"), 303);
  })
  .openapi(pickerRoute, async (c) => {
    const token = getCookie(c, TOKEN_COOKIE) ?? "";
    if (!(await isValid(c, token))) return c.html(invalidTokenPage(), 410);
    const db = createDb(c.env.DB);
    const {
      google_refresh_token: refreshToken,
      google_api_key: developerKey,
      google_project_number: appId,
    } = await getConfigs(db, c.env, [
      "google_refresh_token",
      "google_api_key",
      "google_project_number",
    ]);
    if (developerKey === undefined || appId === undefined) {
      const missing = [
        ...(developerKey === undefined ? ["google_api_key"] : []),
        ...(appId === undefined ? ["google_project_number"] : []),
      ];
      return c.html(missingPickerConfigPage(missing), 500);
    }
    const loginAgain = () =>
      c.html(retryLoginPage("Google にログインしてください。", token), 400);
    if (refreshToken === undefined) return loginAgain();

    let accessToken: string;
    try {
      const provider = await getGoogleTokenProviderFromEnv(db, c.env);
      // 選んでいる間に期限が切れないよう、取得済みのトークンは使わない
      provider.invalidate();
      accessToken = await provider.getAccessToken();
    } catch (error) {
      if (
        error instanceof GoogleAuthError &&
        error.code === "refresh_token_revoked"
      ) {
        return loginAgain();
      }
      throw error;
    }
    const nonce = toBase64(cryptoRandomBytes(16));
    c.header("Content-Security-Policy", pickerContentSecurityPolicy(nonce));
    // Google が呼び出し元を確かめられるよう、オリジンだけを送る。この URL にトークンは無い
    c.header("Referrer-Policy", "strict-origin");
    return c.html(
      pickerPage({
        target: c.req.valid("query").target,
        token,
        accessToken,
        appId,
        developerKey,
        nonce,
      }),
      200,
    );
  })
  .openapi(selectRoute, async (c) => {
    const { token = "", spreadsheetId, folderId } = c.req.valid("form");
    if (!(await isValid(c, token))) return c.html(invalidTokenPage(), 410);
    const db = createDb(c.env.DB);
    const tokenProvider = await getGoogleTokenProviderFromEnv(db, c.env);

    if (spreadsheetId !== undefined) {
      if (!(await canOpenSpreadsheet(tokenProvider, spreadsheetId))) {
        return c.html(unusableFilePage("spreadsheet"), 400);
      }
      await setConfig(db, c.env, "spreadsheet_id", spreadsheetId);
      // 以前のスプレッドシートの内容を返さないようにする
      await invalidateSheetCache(db);
      const storage = await getConfig(db, c.env, "storage_provider");
      if (storage === "google_drive") {
        return c.redirect(pickerUrl("folder"), 303);
      }
    } else if (folderId !== undefined) {
      if (!(await isWritableFolder(tokenProvider, folderId))) {
        return c.html(unusableFilePage("folder"), 400);
      }
      await setConfig(db, c.env, "google_drive_folder_id", folderId);
    }
    return complete(c, token);
  });
