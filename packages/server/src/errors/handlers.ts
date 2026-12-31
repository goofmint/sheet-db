import type { z } from "@hono/zod-openapi";
import { PARSE_ERROR_CODES, parseErrorBody } from "@sheetdb/shared";
import type { Context, ErrorHandler, NotFoundHandler } from "hono";
import { GoogleAuthError } from "../google/index.ts";
import { type LogEvent, type LogFields, logError } from "../log/index.ts";
import { SheetsApiError } from "../sheets/errors.ts";
import { StorageError } from "../storage/errors.ts";
import { fromZodError, toParseError } from "./convert.ts";
import { operationForbidden } from "./factories.ts";
import type { ParseError } from "./parse-error.ts";

function respond(c: Context, { code, message, status }: ParseError) {
  return c.json(parseErrorBody(code, message), status);
}

/** 例外の種類に応じたイベント名を返す。 */
function eventOf(error: unknown): LogEvent {
  if (error instanceof SheetsApiError) return "sheets_api_error";
  if (error instanceof GoogleAuthError) return "google_auth_error";
  if (error instanceof StorageError) return "storage_error";
  return "internal_error";
}

/** 内部エラー（コード 1）として応答する例外の原因をログに残す。 */
export function logInternalError(error: unknown, fields?: LogFields): void {
  logError(eventOf(error), error, fields);
}

/** 投げられた例外を Parse 形式のレスポンスにする。 */
export const handleError: ErrorHandler = (error, c) => {
  const parseError = toParseError(error);
  if (parseError.code === PARSE_ERROR_CODES.InternalServerError) {
    logInternalError(error);
  }
  return respond(c, parseError);
};

/** 未定義のルートは、未対応の操作（119）として 404 で返す。 */
export const handleNotFound: NotFoundHandler = (c) =>
  respond(c, operationForbidden("Route not found.", 404));

/** ルートの入力検証（Zod）の失敗を Parse 形式にする `defaultHook`。 */
export function handleValidation(
  result: { success: true } | { success: false; error: z.ZodError },
): void {
  if (!result.success) throw fromZodError(result.error);
}
