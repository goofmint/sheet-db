import { z } from "zod";
import { SheetsApiError } from "../sheets/errors.ts";
import { StorageError } from "../storage/errors.ts";
import { GoogleAuthError } from "./errors.ts";

/**
 * 外部サービスの呼び出しに失敗した原因の分類（設計 §10.4）。ログの `errorKind` に出す。
 *
 * - `auth`: 認証の失敗か権限の不足（401 / 403、リフレッシュトークンの失効など）
 * - `not_found`: スプレッドシートやシート、保存先が無い（404）
 * - `quota`: クォータ超過（429 と、クォータを理由とする 403）
 * - `invalid_request`: 要求の誤り（400 とその他の 4xx）
 * - `unavailable`: 相手側の障害（5xx）
 * - `network`: 応答を受け取れなかった
 * - `unknown`: 応答を解釈できないなど、上のどれでもない
 */
export type ErrorKind =
  | "auth"
  | "not_found"
  | "quota"
  | "invalid_request"
  | "unavailable"
  | "network"
  | "unknown";

/** 403 のうち、429 と同じクォータ超過を表す Google のエラーコード。 */
const QUOTA_REASONS = new Set([
  "rateLimitExceeded",
  "userRateLimitExceeded",
  "quotaExceeded",
  "dailyLimitExceeded",
  "RATE_LIMIT_EXCEEDED",
  "RESOURCE_EXHAUSTED",
]);

export function isQuotaReason(reason: string | undefined): boolean {
  return reason !== undefined && QUOTA_REASONS.has(reason);
}

/** 想定外の文字列をエラーやログに載せないよう、Google のエラーコードの形だけを通す。 */
export const googleReasonSchema = z
  .string()
  .regex(/^[A-Za-z_]{1,64}$/)
  .optional()
  .catch(undefined);

/** 失敗した応答を、HTTP ステータスと Google のエラーコードから分類する。 */
export function httpErrorKind(status: number, reason?: string): ErrorKind {
  if (status === 429 || (status === 403 && isQuotaReason(reason))) {
    return "quota";
  }
  if (status === 401 || status === 403) return "auth";
  if (status === 404) return "not_found";
  if (status >= 500) return "unavailable";
  return status >= 300 ? "invalid_request" : "unknown";
}

function sheetsErrorKind(error: SheetsApiError): ErrorKind {
  if (error.status !== undefined) {
    return httpErrorKind(error.status, error.googleReason);
  }
  switch (error.reason) {
    case "network_error":
      return "network";
    // 一覧に指定した名前のシートが無い
    case "not_found":
      return "not_found";
    default:
      return "unknown";
  }
}

function authErrorKind({ code, status }: GoogleAuthError): ErrorKind {
  switch (code) {
    // 失効したトークンは 400 で届くため、ステータスでは分類しない
    case "refresh_token_revoked":
    case "token_request_rejected":
    case "authorization_code_rejected":
    case "scope_not_granted":
      return "auth";
    case "token_endpoint_unavailable":
      return status === undefined ? "network" : httpErrorKind(status);
    default:
      return "unknown";
  }
}

function storageErrorKind(error: StorageError): ErrorKind | undefined {
  if (error.status !== undefined) {
    return httpErrorKind(error.status, error.reason);
  }
  switch (error.code) {
    // ステータスが無いのは、Google のアクセストークンを取得できなかった場合
    case "request_rejected":
      return "auth";
    case "unavailable":
      return "unavailable";
    case "network_error":
      return "network";
    default:
      return undefined;
  }
}

/** 外部サービスの呼び出しの失敗を分類する。それ以外の例外なら undefined。 */
export function errorKindOf(error: unknown): ErrorKind | undefined {
  if (error instanceof SheetsApiError) return sheetsErrorKind(error);
  if (error instanceof GoogleAuthError) return authErrorKind(error);
  if (error instanceof StorageError) return storageErrorKind(error);
  return undefined;
}
