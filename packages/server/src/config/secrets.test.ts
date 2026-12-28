import { SECRET_NAMES } from "@sheetdb/shared";
import { describe, expect, it } from "vitest";
import { ConfigError } from "./errors.ts";
import { getSecret } from "./secrets.ts";

describe("getSecret", () => {
  it.each(SECRET_NAMES)("%s の値を返す", (name) => {
    expect(getSecret({ [name]: "dummy" }, name)).toBe("dummy");
  });

  it.each([{}, { MASTER_KEY: "" }])(
    "未設定・空文字なら Secret 名だけを含むエラーにする (%#)",
    (env) => {
      expect(() =>
        getSecret({ ...env, REST_API_KEY: "other-value" }, "MASTER_KEY"),
      ).toThrow(
        new ConfigError("Workers Secret MASTER_KEY が設定されていません"),
      );
    },
  );
});
