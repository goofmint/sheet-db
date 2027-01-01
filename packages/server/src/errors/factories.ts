import { PARSE_ERROR_CODES, type ParseErrorCode } from "@sheetdb/shared";
import { ParseError, type ErrorStatusCode } from "./parse-error.ts";

function factory(code: ParseErrorCode) {
  return (message?: string, status?: ErrorStatusCode) =>
    new ParseError(code, message, status);
}

/** 1: 内部エラー。詳細を漏らさないよう、メッセージは指定できない。 */
export const internalServerError = () =>
  new ParseError(PARSE_ERROR_CODES.InternalServerError);
/** 101: オブジェクトが存在しない、ACL による拒否、ログイン失敗。 */
export const objectNotFound = factory(PARSE_ERROR_CODES.ObjectNotFound);
/** 102 */
export const invalidQuery = factory(PARSE_ERROR_CODES.InvalidQuery);
/** 103 */
export const invalidClassName = factory(PARSE_ERROR_CODES.InvalidClassName);
/** 105 */
export const invalidKeyName = factory(PARSE_ERROR_CODES.InvalidKeyName);
/** 107: バッチの件数やパスの誤り、`/scriptlog` のクエリの誤り。 */
export const invalidJson = factory(PARSE_ERROR_CODES.InvalidJson);
/** 111 */
export const incorrectType = factory(PARSE_ERROR_CODES.IncorrectType);
/** 119: 権限なし、未対応の操作。 */
export const operationForbidden = factory(PARSE_ERROR_CODES.OperationForbidden);
/** 125 */
export const invalidEmailAddress = factory(
  PARSE_ERROR_CODES.InvalidEmailAddress,
);
/** 129: `max_file_size_bytes` の超過。HTTP ステータスは 413 とする。 */
export const fileTooLarge = () =>
  new ParseError(PARSE_ERROR_CODES.FileTooLarge, undefined, 413);
/** 130 */
export const fileSaveError = factory(PARSE_ERROR_CODES.FileSaveError);
/** 141 */
export const sheetCreationDisabled = factory(
  PARSE_ERROR_CODES.SheetCreationDisabled,
);
/** 142 */
export const validationError = factory(PARSE_ERROR_CODES.ValidationError);
/** 153 */
export const fileDeleteError = factory(PARSE_ERROR_CODES.FileDeleteError);
/** 155: レート制限の超過。 */
export const requestLimitExceeded = factory(
  PARSE_ERROR_CODES.RequestLimitExceeded,
);
/** 200 */
export const usernameMissing = factory(PARSE_ERROR_CODES.UsernameMissing);
/** 201 */
export const passwordMissing = factory(PARSE_ERROR_CODES.PasswordMissing);
/** 202 */
export const usernameTaken = factory(PARSE_ERROR_CODES.UsernameTaken);
/** 203 */
export const emailTaken = factory(PARSE_ERROR_CODES.EmailTaken);
/** 204 */
export const emailMissing = factory(PARSE_ERROR_CODES.EmailMissing);
/** 205 */
export const emailNotFound = factory(PARSE_ERROR_CODES.EmailNotFound);
/** 206 */
export const sessionMissing = factory(PARSE_ERROR_CODES.SessionMissing);
/** 209 */
export const invalidSessionToken = factory(
  PARSE_ERROR_CODES.InvalidSessionToken,
);
/** 252 */
export const unsupportedService = factory(PARSE_ERROR_CODES.UnsupportedService);
