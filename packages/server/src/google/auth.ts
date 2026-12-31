import { z } from "zod";
import {
  ConfigError,
  getConfig,
  getSecret,
  type ConfigEnv,
} from "../config/index.ts";
import type { Db } from "../db/index.ts";
import type { SecretBindings } from "../env.ts";
import { GoogleAuthError } from "./errors.ts";

const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
/** 期限のこの時間前から再取得する。 */
const EXPIRY_MARGIN_MS = 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
/** 429 / 5xx / 通信エラー時の再試行間隔（設計 §5.4 の最大 3 回）。 */
const RETRY_DELAYS_MS = [500, 1000, 2000];

const tokenSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive(),
});
/** 想定外の文字列をエラーに載せないよう、OAuth エラーコードの形だけを通す。 */
const errorSchema = z.object({ error: z.string().regex(/^[a-z_]{1,64}$/) });

/** 取得済みトークンの置き場所。I/O や Promise は持たせない。 */
export interface AccessTokenCache {
  /** 無効化のたびに増やす。古い世代で始めた取得の結果は保存しない。 */
  generation: number;
  entry?: { accessToken: string; refreshAt: number } | undefined;
}

export interface GoogleTokenProviderOptions {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  fetch?: typeof fetch;
  /** 現在時刻（ミリ秒） */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** 省略時はこのプロバイダー専用のキャッシュを使う。 */
  cache?: AccessTokenCache;
}

export interface GoogleTokenProvider {
  /** 有効なアクセストークンを返す。取得できなければ GoogleAuthError。 */
  getAccessToken(): Promise<string>;
  /** キャッシュを破棄する。API が 401 を返したときに呼ぶ。 */
  invalidate(): void;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * リフレッシュトークンからアクセストークンを取得するプロバイダーを作る。
 * 取得中の Promise を保持するため、リクエストをまたいで共有しないこと。
 * リクエスト間で共有してよいのは `cache` だけ。
 */
export function createGoogleTokenProvider({
  clientId,
  clientSecret,
  refreshToken,
  fetch: fetchFn = fetch,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  cache = { generation: 0 },
}: GoogleTokenProviderOptions): GoogleTokenProvider {
  let inFlight: { generation: number; token: Promise<string> } | undefined;

  /** 1 回だけ要求する。再試行できる失敗は、例外にせず値で返す。 */
  async function requestToken() {
    const startedAt = now();
    let response: Response;
    let body: unknown;
    try {
      response = await fetchFn(TOKEN_ENDPOINT, {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: clientId,
          client_secret: clientSecret,
          refresh_token: refreshToken,
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      // 失敗の応答は、本文が途切れてもステータスで分類する
      body = parseJson(
        await (response.ok ? response.text() : response.text().catch(() => "")),
      );
    } catch {
      return new GoogleAuthError("token_endpoint_unavailable");
    }

    const { status } = response;
    if (status === 429 || status >= 500) {
      return new GoogleAuthError(
        "token_endpoint_unavailable",
        undefined,
        status,
      );
    }
    if (!response.ok) {
      const googleError = errorSchema.safeParse(body).data?.error;
      throw new GoogleAuthError(
        googleError === "invalid_grant"
          ? "refresh_token_revoked"
          : "token_request_rejected",
        googleError,
        status,
      );
    }

    const token = tokenSchema.safeParse(body);
    if (!token.success) throw new GoogleAuthError("invalid_token_response");
    return {
      accessToken: token.data.access_token,
      refreshAt: startedAt + token.data.expires_in * 1000 - EXPIRY_MARGIN_MS,
    };
  }

  async function requestWithRetry() {
    for (let retries = 0; ; retries += 1) {
      const result = await requestToken();
      if (!(result instanceof GoogleAuthError)) return result;
      const delay = RETRY_DELAYS_MS[retries];
      if (delay === undefined) throw result;
      await sleep(delay);
    }
  }

  return {
    async getAccessToken() {
      if (cache.entry && now() < cache.entry.refreshAt) {
        return cache.entry.accessToken;
      }
      const { generation } = cache;
      if (inFlight?.generation === generation) return inFlight.token;

      const token = requestWithRetry()
        .then((entry) => {
          if (cache.generation === generation) cache.entry = entry;
          return entry.accessToken;
        })
        .finally(() => {
          if (inFlight?.token === token) inFlight = undefined;
        });
      inFlight = { generation, token };
      return token;
    },
    invalidate() {
      cache.generation += 1;
      cache.entry = undefined;
    },
  };
}

/**
 * isolate 内でリクエストをまたいで使うトークンのキャッシュ。
 * 単一テナントなので 1 件だけ持ち、認証情報が変わったら作り直す。
 */
let shared: { key: string; cache: AccessTokenCache } | undefined;

async function sharedCache(credentials: string[]): Promise<AccessTokenCache> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(credentials)),
  );
  const key = new Uint8Array(digest).join();
  if (!shared || shared.key !== key) {
    shared = { key, cache: { generation: 0 } };
  }
  return shared.cache;
}

/**
 * 認証情報からプロバイダーを作る。
 * リクエストごとに呼び出す。取得済みのトークンは isolate 内で再利用される。
 */
export async function getGoogleTokenProvider(
  options: Omit<GoogleTokenProviderOptions, "cache">,
): Promise<GoogleTokenProvider> {
  const { clientId, clientSecret, refreshToken } = options;
  return createGoogleTokenProvider({
    ...options,
    cache: await sharedCache([clientId, clientSecret, refreshToken]),
  });
}

/**
 * Secret と D1 の設定からプロバイダーを作る。未設定なら ConfigError。
 * リクエストごとに呼び出す。取得済みのトークンは isolate 内で再利用される。
 */
export async function getGoogleTokenProviderFromEnv(
  db: Db,
  env: ConfigEnv &
    Pick<SecretBindings, "GOOGLE_CLIENT_ID" | "GOOGLE_CLIENT_SECRET">,
  overrides: Pick<GoogleTokenProviderOptions, "fetch" | "now" | "sleep"> = {},
): Promise<GoogleTokenProvider> {
  const clientId = getSecret(env, "GOOGLE_CLIENT_ID");
  const clientSecret = getSecret(env, "GOOGLE_CLIENT_SECRET");
  const refreshToken = await getConfig(db, env, "google_refresh_token");
  if (refreshToken === undefined) {
    throw new ConfigError("設定 google_refresh_token が設定されていません");
  }

  return getGoogleTokenProvider({
    ...overrides,
    clientId,
    clientSecret,
    refreshToken,
  });
}
