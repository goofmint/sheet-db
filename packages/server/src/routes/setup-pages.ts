import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { html } from "hono/html";
import { createDb } from "../db/index.ts";
import type { AppEnv } from "../env.ts";
import {
  handleValidation,
  logInternalError,
  toParseError,
} from "../errors/index.ts";
import { rateLimitByIp } from "../middleware/rate-limit.ts";
import { isValidSetupToken } from "../setup/index.ts";
import { messagePage, page, setPageHeaders } from "../utils/html-page.ts";

const invalidTokenPage = () =>
  messagePage(
    "セットアップを続けられません",
    "リンクが正しくないか、有効期限が切れているか、セットアップが完了しています。CLI からもう一度セットアップを開始してください。",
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
        <a href="/setup/oauth/start?token=${encodeURIComponent(token)}"
          >Google でログイン</a
        >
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
  responses: { 501: htmlResponse("未実装"), ...commonResponses },
});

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
  // TODO(T9-8): Google の同意画面へリダイレクトする
  .openapi(oauthStartRoute, async (c) => {
    const { token = "" } = c.req.valid("query");
    if (!(await isValid(c, token))) return c.html(invalidTokenPage(), 410);
    return c.html(
      messagePage("準備中です", "Google へのログインはまだ利用できません。"),
      501,
    );
  });
