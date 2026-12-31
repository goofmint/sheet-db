import { PARSE_ERROR_CODES } from "@sheetdb/shared";
import { ConfigError } from "../config/errors.ts";
import { EmailDisabledError, EmailSendError } from "../email/errors.ts";
import { ParseError } from "../errors/parse-error.ts";
import { errorKindOf } from "../google/error-kind.ts";
import { GoogleAuthError } from "../google/errors.ts";
import { SheetsApiError } from "../sheets/errors.ts";
import { StorageError } from "../storage/errors.ts";

/** 自前の例外のうち、`message` に秘匿情報を含めないと定めているもの。 */
function safeMessage(error: Error): string | undefined {
  // 内部エラーの詳細は、応答にも載せない（設計 §4.5）
  if (error instanceof ParseError) {
    return error.code === PARSE_ERROR_CODES.InternalServerError
      ? undefined
      : error.message;
  }
  return error instanceof ConfigError ||
    error instanceof EmailDisabledError ||
    error instanceof GoogleAuthError ||
    error instanceof SheetsApiError ||
    error instanceof StorageError
    ? error.message
    : undefined;
}

/** 自前の例外が持つ、固定の分類や外部サービスのエラーコード。 */
function classification(error: Error): Record<string, unknown> {
  if (error instanceof ParseError) return { code: error.code };
  if (error instanceof SheetsApiError) {
    const { reason, status, googleReason } = error;
    return { errorCode: reason, status, reason: googleReason };
  }
  if (error instanceof GoogleAuthError) {
    const { code, status, googleError } = error;
    return { errorCode: code, status, reason: googleError };
  }
  if (error instanceof StorageError) {
    const { code, status, reason } = error;
    return { errorCode: code, status, reason };
  }
  return error instanceof EmailSendError ? { errorCode: error.code } : {};
}

/**
 * 例外を、ログに出してよい項目だけにする（設計 §10.3）。任意の例外の `name` と
 * `message` には秘匿情報やシートの内容が入りうるため、コンストラクター名だけを使う。
 */
export function describeError(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { errorName: typeof error };
  return {
    errorName: error.constructor.name,
    errorKind: errorKindOf(error),
    ...classification(error),
    message: safeMessage(error),
  };
}
