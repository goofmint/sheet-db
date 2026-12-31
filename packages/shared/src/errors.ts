/** API が返す Parse 互換のエラーコード（設計 §4.5、252 は §6.2）。 */
export const PARSE_ERROR_CODES = {
  InternalServerError: 1,
  /** ログイン失敗と、ACL による単体取得・更新・削除の拒否にも使う。 */
  ObjectNotFound: 101,
  InvalidQuery: 102,
  InvalidClassName: 103,
  InvalidKeyName: 105,
  /** SheetDB では、バッチの件数とパスの誤りだけに使う（設計 §4.2）。 */
  InvalidJson: 107,
  IncorrectType: 111,
  /** 権限なしのほか、未対応の操作にも使う。 */
  OperationForbidden: 119,
  InvalidEmailAddress: 125,
  FileTooLarge: 129,
  /** ストレージへの保存と `_Files` への記録の失敗、空のファイル。 */
  FileSaveError: 130,
  /** Parse では Cloud Code の失敗（ScriptFailed）。SheetDB では設定によるシート作成の禁止を表す。 */
  SheetCreationDisabled: 141,
  ValidationError: 142,
  /** ストレージか `_Files` からの削除の失敗と、削除するファイルが無い場合。 */
  FileDeleteError: 153,
  /** レート制限の超過（設計 §4.6）。 */
  RequestLimitExceeded: 155,
  UsernameMissing: 200,
  PasswordMissing: 201,
  UsernameTaken: 202,
  EmailTaken: 203,
  EmailMissing: 204,
  EmailNotFound: 205,
  SessionMissing: 206,
  InvalidSessionToken: 209,
  UnsupportedService: 252,
} as const;
export type ParseErrorName = keyof typeof PARSE_ERROR_CODES;
export type ParseErrorCode = (typeof PARSE_ERROR_CODES)[ParseErrorName];

/** エラーコードごとの既定メッセージ。 */
export const PARSE_ERROR_MESSAGES = {
  1: "Internal server error.",
  101: "Object not found.",
  102: "Invalid query.",
  103: "Invalid class name.",
  105: "Invalid key name.",
  107: "Invalid JSON.",
  111: "Incorrect type.",
  119: "Operation forbidden.",
  125: "Email address format is invalid.",
  129: "File is too large.",
  130: "Could not save the file.",
  141: "Sheet creation via API is disabled.",
  142: "Validation failed.",
  153: "Could not delete the file.",
  155: "Too many requests",
  200: "Username is required.",
  201: "Password is required.",
  202: "Account already exists for this username.",
  203: "Account already exists for this email address.",
  204: "An email address is required.",
  205: "No user found with this email address.",
  206: "Session token is required.",
  209: "Invalid session token.",
  252: "This authentication method is unsupported.",
} as const satisfies Record<ParseErrorCode, string>;

/** レスポンス本文の形式（設計 §4.1）。 */
export interface ParseErrorBody {
  code: ParseErrorCode;
  error: string;
}

/** エラーレスポンスの本文を作る。`message` を省略すると既定メッセージになる。 */
export function parseErrorBody(
  code: ParseErrorCode,
  message: string = PARSE_ERROR_MESSAGES[code],
): ParseErrorBody {
  return { code, error: message };
}
