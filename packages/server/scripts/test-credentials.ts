import { z } from "zod";
import { toBase64Url } from "../src/encoding/base64.ts";
import { cryptoRandomBytes } from "../src/parse/index.ts";

/**
 * `get-test-credentials.mjs` の処理のうち、入出力を伴わない部分。
 * Node が型を取り除いて直接読み込むため、消去できない構文（enum など）は使わない。
 */

const SPREADSHEETS_ENDPOINT = "https://sheets.googleapis.com/v4/spreadsheets";
const REQUEST_TIMEOUT_MS = 30_000;

export const TEST_SPREADSHEET_TITLE = "sheetdb-test";

/** `state` や PKCE の code_verifier に使う、推測できない文字列。 */
export const randomToken = () => toBase64Url(cryptoRandomBytes(32));

/** PKCE の code_challenge（S256）を求める。 */
export async function codeChallengeOf(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return toBase64Url(new Uint8Array(digest));
}

const clientEnvSchema = z.object({
  GOOGLE_CLIENT_ID: z.string().min(1),
  GOOGLE_CLIENT_SECRET: z.string().min(1),
});

/** OAuth クライアントの情報を環境変数から読む。エラーには入力値を含めない。 */
export function readClientCredentials(
  env: Readonly<Record<string, string | undefined>>,
): { clientId: string; clientSecret: string } {
  const { data } = clientEnvSchema.safeParse(env);
  if (!data) {
    throw new Error(
      "環境変数 GOOGLE_CLIENT_ID と GOOGLE_CLIENT_SECRET を指定してください",
    );
  }
  return {
    clientId: data.GOOGLE_CLIENT_ID,
    clientSecret: data.GOOGLE_CLIENT_SECRET,
  };
}

/** 想定外の文字列を端末に出さないよう、OAuth エラーコードの形だけを通す。 */
const oauthErrorSchema = z
  .string()
  .regex(/^[a-z_]{1,64}$/)
  .catch("unknown_error");

export type CallbackResult =
  | { type: "code"; code: string }
  /** Google が返したエラー。`access_denied` など */
  | { type: "denied"; error: string }
  /** favicon の要求や `state` の一致しない要求。待ち受けを続ける */
  | { type: "ignored" };

/** ローカルで受けた要求が、開始した認可への応答かを確かめて結果を取り出す。 */
export function parseCallback(
  requestUrl: string,
  redirectUri: string,
  state: string,
): CallbackResult {
  const expected = new URL(redirectUri);
  const url = URL.parse(requestUrl, expected);
  if (
    url?.pathname !== expected.pathname ||
    url.searchParams.get("state") !== state
  ) {
    return { type: "ignored" };
  }
  const code = url.searchParams.get("code");
  if (code) return { type: "code", code };
  return {
    type: "denied",
    error: oauthErrorSchema.parse(url.searchParams.get("error")),
  };
}

const createdSchema = z.object({ spreadsheetId: z.string().min(1) });

/** テスト用のスプレッドシートを作り、その ID を返す。応答の本文はエラーに含めない。 */
export async function createTestSpreadsheet(
  accessToken: string,
  fetchFn: typeof fetch = fetch,
): Promise<string> {
  const response = await fetchFn(
    `${SPREADSHEETS_ENDPOINT}?fields=spreadsheetId`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ properties: { title: TEST_SPREADSHEET_TITLE } }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
  );
  if (!response.ok) {
    throw new Error(
      `スプレッドシートを作成できません（HTTP ${response.status}）。` +
        "Google Cloud のプロジェクトで Google Sheets API が有効か確認してください",
    );
  }
  const created = createdSchema.safeParse(
    await response.json().catch(() => undefined),
  );
  if (!created.success) {
    throw new Error("スプレッドシートの作成の応答を解釈できません");
  }
  return created.data.spreadsheetId;
}
