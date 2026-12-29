import {
  PARSE_ERROR_CODES,
  PARSE_ERROR_MESSAGES,
  type ParseErrorCode,
} from "@sheetdb/shared";
import type {
  ClientErrorStatusCode,
  ServerErrorStatusCode,
} from "hono/utils/http-status";

export type ErrorStatusCode = ClientErrorStatusCode | ServerErrorStatusCode;

/** Parse Server と同じ対応で、エラーコードの既定の HTTP ステータスを返す（設計 §4.5）。 */
export function httpStatusOf(code: ParseErrorCode): ErrorStatusCode {
  switch (code) {
    case PARSE_ERROR_CODES.InternalServerError:
      return 500;
    case PARSE_ERROR_CODES.ObjectNotFound:
      return 404;
    case PARSE_ERROR_CODES.RequestLimitExceeded:
      return 429;
    default:
      return 400;
  }
}

/**
 * Parse 形式でクライアントに返すエラー。ルートやミドルウェアから投げる。
 * `message` はそのままレスポンスに載るため、秘匿情報や内部情報を含めない。
 * 内部エラー（コード 1）は `internalServerError()` で作る。
 */
export class ParseError extends Error {
  override readonly name = "ParseError";

  constructor(
    readonly code: ParseErrorCode,
    message: string = PARSE_ERROR_MESSAGES[code],
    readonly status: ErrorStatusCode = httpStatusOf(code),
  ) {
    super(message);
  }
}
