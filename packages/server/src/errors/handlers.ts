import type { Hook } from "@hono/zod-openapi";
import { PARSE_ERROR_CODES, parseErrorBody } from "@sheetdb/shared";
import type { Context, ErrorHandler, NotFoundHandler } from "hono";
import { ConfigError } from "../config/index.ts";
import type { AppEnv } from "../env.ts";
import { GoogleAuthError } from "../google/index.ts";
import { fromZodError, toParseError } from "./convert.ts";
import { operationForbidden } from "./factories.ts";
import type { ParseError } from "./parse-error.ts";

function respond(c: Context<AppEnv>, { code, message, status }: ParseError) {
  return c.json(parseErrorBody(code, message), status);
}

/**
 * 内部エラーの原因をログに残す。任意の例外のメッセージには秘匿情報が
 * 入りうるため、含めないと定めている型以外は例外名だけを出力する。
 */
function logInternalError(error: Error): void {
  const safe = error instanceof ConfigError || error instanceof GoogleAuthError;
  console.error(
    `Internal server error: ${error.name}${safe ? `: ${error.message}` : ""}`,
  );
}

/** 投げられた例外を Parse 形式のレスポンスにする。 */
export const handleError: ErrorHandler<AppEnv> = (error, c) => {
  const parseError = toParseError(error);
  if (parseError.code === PARSE_ERROR_CODES.InternalServerError) {
    logInternalError(error);
  }
  return respond(c, parseError);
};

/** 未定義のルートは、未対応の操作（119）として 404 で返す。 */
export const handleNotFound: NotFoundHandler<AppEnv> = (c) =>
  respond(c, operationForbidden("Route not found.", 404));

/** ルートの入力検証（Zod）の失敗を Parse 形式にする `defaultHook`。 */
export const handleValidation: Hook<unknown, AppEnv, string, unknown> = (
  result,
) => {
  if (!result.success) throw fromZodError(result.error);
};
