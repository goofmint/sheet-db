import { describe, expect, it } from "vitest";
import { sheetsTestFromEnv } from "./sheets-test-target.ts";

const complete = {
  TEST_SPREADSHEET_ID: "sheet",
  TEST_GOOGLE_CLIENT_ID: "client",
  TEST_GOOGLE_CLIENT_SECRET: "dummy-secret",
  TEST_GOOGLE_REFRESH_TOKEN: "dummy-refresh",
};

describe("sheetsTestFromEnv", () => {
  it("4 つの環境変数が揃っていれば接続先を返す", () => {
    expect(sheetsTestFromEnv(complete)).toEqual({
      spreadsheetId: "sheet",
      clientId: "client",
      clientSecret: "dummy-secret",
      refreshToken: "dummy-refresh",
    });
  });

  it.each(Object.keys(complete))("%s が無いか空なら undefined", (name) => {
    expect(sheetsTestFromEnv({ ...complete, [name]: undefined })).toBe(
      undefined,
    );
    // GitHub Actions では、未登録のシークレットが空文字になる
    expect(sheetsTestFromEnv({ ...complete, [name]: "" })).toBe(undefined);
  });
});
