import { describe, expect, it } from "vitest";
import {
  PARSE_ERROR_CODES,
  PARSE_ERROR_MESSAGES,
  parseErrorBody,
  type ParseErrorCode,
} from "./index.ts";

describe("PARSE_ERROR_CODES", () => {
  it("設計 §4.5 / §6.2 のコードと一致する", () => {
    expect(PARSE_ERROR_CODES).toEqual({
      InternalServerError: 1,
      ObjectNotFound: 101,
      InvalidQuery: 102,
      InvalidClassName: 103,
      InvalidKeyName: 105,
      InvalidJson: 107,
      IncorrectType: 111,
      OperationForbidden: 119,
      InvalidEmailAddress: 125,
      FileTooLarge: 129,
      FileSaveError: 130,
      SheetCreationDisabled: 141,
      ValidationError: 142,
      FileDeleteError: 153,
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
    });
  });

  it("未定義のコードは型エラーになる", () => {
    // @ts-expect-error 999 は ParseErrorCode に含まれない
    const code: ParseErrorCode = 999;
    expect(Object.values(PARSE_ERROR_CODES)).not.toContain(code);
  });
});

describe("parseErrorBody", () => {
  it.each(Object.values(PARSE_ERROR_CODES))(
    "%i に空でない既定メッセージを使う",
    (code) => {
      expect(PARSE_ERROR_MESSAGES[code]).not.toBe("");
      expect(parseErrorBody(code)).toEqual({
        code,
        error: PARSE_ERROR_MESSAGES[code],
      });
    },
  );

  it("指定したメッセージを優先する", () => {
    expect(
      parseErrorBody(PARSE_ERROR_CODES.InvalidQuery, "$text is not supported."),
    ).toEqual({
      code: 102,
      error: "$text is not supported.",
    });
  });
});
