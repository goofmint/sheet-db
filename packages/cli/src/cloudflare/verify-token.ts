import { z } from "zod";
import { outputTail } from "../command-output.ts";
import type { Host } from "../host.ts";

const API_BASE_URL = "https://api.cloudflare.com/client/v4";
/** アカウントが所有する API トークンの接頭辞。ユーザーのトークンとは確認先が違う。 */
const ACCOUNT_TOKEN_PREFIX = "cfat_";
const REQUEST_TIMEOUT_MS = 10_000;

const responseSchema = z.object({
  success: z.boolean(),
  errors: z
    .array(z.object({ code: z.number(), message: z.string() }))
    .default([]),
  result: z.object({ status: z.string() }).nullish(),
});

/**
 * Cloudflare の API トークン（ユーザー所有か、`accountId` のアカウント所有）が有効かを確認する。
 * 有効なら `undefined`、そうでなければ利用者に見せる理由を返す。理由にトークンは含めない。
 */
export async function verifyApiToken(
  host: Host,
  accountId: string,
  token: string,
): Promise<string | undefined> {
  const owner = token.startsWith(ACCOUNT_TOKEN_PREFIX)
    ? `accounts/${encodeURIComponent(accountId)}`
    : "user";
  let status: number;
  let body: unknown;
  try {
    const response = await host.fetch(
      `${API_BASE_URL}/${owner}/tokens/verify`,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
        // リダイレクト先にトークンを送らない
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
    status = response.status;
    body = await response.json();
  } catch {
    return "Cloudflare API に接続できないか、応答を読み取れません。";
  }
  const parsed = responseSchema.safeParse(body).data;
  if (parsed === undefined || status === 429 || status >= 500) {
    return `Cloudflare API から正しい応答がありません（HTTP ${status}）。`;
  }
  const { success, errors, result } = parsed;
  if (!success) {
    const detail = errors
      .map(({ code, message }) => `${message}（コード ${code}）`)
      .join("、");
    return outputTail(
      `トークンが無効です（HTTP ${status}）。${detail && `Cloudflare の応答: ${detail}`}`,
      token,
    );
  }
  if (result?.status !== "active") {
    return outputTail(
      `トークンが有効な状態ではありません（状態: ${result?.status ?? "不明"}）。`,
      token,
    );
  }
  return undefined;
}
