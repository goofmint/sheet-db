import { z } from "zod";
import { GoogleAuthError } from "./errors.ts";

const AUTHORIZATION_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const REQUEST_TIMEOUT_MS = 10_000;

/** Picker で選んだファイルと、アプリが作ったファイルだけを扱える最小のスコープ。 */
export const DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";

export interface AuthorizationUrlOptions {
  clientId: string;
  redirectUri: string;
  state: string;
  /** PKCE（S256）の code_challenge。省略すると PKCE を使わない。 */
  codeChallenge?: string;
}

/** 同意画面の URL を作る。毎回リフレッシュトークンを受け取れるよう、必ず同意を求める。 */
export function buildAuthorizationUrl({
  clientId,
  redirectUri,
  state,
  codeChallenge,
}: AuthorizationUrlOptions): string {
  const url = new URL(AUTHORIZATION_ENDPOINT);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: DRIVE_FILE_SCOPE,
    access_type: "offline",
    prompt: "consent",
    state,
    ...(codeChallenge !== undefined && {
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
    }),
  }).toString();
  return url.href;
}

const tokenSchema = z.object({
  scope: z.string(),
  refresh_token: z.string().min(1).optional(),
});
/** 想定外の文字列をエラーに載せないよう、OAuth エラーコードの形だけを通す。 */
const errorSchema = z.object({ error: z.string().regex(/^[a-z_]{1,64}$/) });

export interface ExchangeCodeOptions {
  clientId: string;
  clientSecret: string;
  code: string;
  /** 同意画面に渡したものと同じ値 */
  redirectUri: string;
  /** 同意画面に `codeChallenge` を渡したときの、元の code_verifier */
  codeVerifier?: string;
  fetch?: typeof fetch;
}

/**
 * 認可コードをリフレッシュトークンに交換する。取得できなければ GoogleAuthError。
 * 認可コードは 1 回しか使えないため、再試行しない。
 */
export async function exchangeAuthorizationCode({
  clientId,
  clientSecret,
  code,
  redirectUri,
  codeVerifier,
  fetch: fetchFn = fetch,
}: ExchangeCodeOptions): Promise<string> {
  let response: Response;
  let body: unknown;
  try {
    response = await fetchFn(TOKEN_ENDPOINT, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: redirectUri,
        ...(codeVerifier !== undefined && { code_verifier: codeVerifier }),
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    body = await response.json().catch(() => undefined);
  } catch {
    throw new GoogleAuthError("token_endpoint_unavailable");
  }
  const { status } = response;
  if (status === 429 || status >= 500) {
    throw new GoogleAuthError("token_endpoint_unavailable", undefined, status);
  }
  if (!response.ok) {
    const googleError = errorSchema.safeParse(body).data?.error;
    throw new GoogleAuthError(
      googleError === "invalid_grant"
        ? "authorization_code_rejected"
        : "token_request_rejected",
      googleError,
      status,
    );
  }
  const token = tokenSchema.safeParse(body);
  if (!token.success) throw new GoogleAuthError("invalid_token_response");
  // 同意画面では、スコープごとに許可を外せる
  if (!token.data.scope.split(" ").includes(DRIVE_FILE_SCOPE)) {
    throw new GoogleAuthError("scope_not_granted");
  }
  if (token.data.refresh_token === undefined) {
    throw new GoogleAuthError("refresh_token_missing");
  }
  return token.data.refresh_token;
}
