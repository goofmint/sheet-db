import type { ConfigKey, ConfigValueTypes } from "@sheetdb/shared";
import { describe, expect, it } from "vitest";
import { decodeConfigValue, encodeConfigValue } from "./codec.ts";
import { ConfigError } from "./errors.ts";

describe("設定値の変換", () => {
  it.each<[ConfigKey, ConfigValueTypes[ConfigKey], string]>([
    ["spreadsheet_id", "123", "123"],
    ["cache_ttl_seconds", 60, "60"],
    ["cache_ttl_seconds", 86_400, "86400"],
    ["session_ttl_seconds", 0, "0"],
    ["query_limit_max", 500, "500"],
    ["log_retention_days", 1, "1"],
    ["log_retention_days", 90, "90"],
    ["verify_user_emails", true, "true"],
    ["allow_add_column_via_api", false, "false"],
    ["storage_provider", "google_drive", "google_drive"],
    [
      "default_acl",
      { "*": { read: true }, "role:admin": { update: true, delete: false } },
      '{"*":{"read":true},"role:admin":{"update":true,"delete":false}}',
    ],
  ])("%s を文字列と相互に変換する", (key, value, raw) => {
    expect(encodeConfigValue(key, value)).toBe(raw);
    expect(decodeConfigValue(key, raw)).toEqual(value);
  });

  it.each<[ConfigKey, string]>([
    ["spreadsheet_id", ""],
    ["cache_ttl_seconds", ""],
    ["cache_ttl_seconds", "0"],
    ["cache_ttl_seconds", "59"],
    ["cache_ttl_seconds", "86401"],
    ["cache_ttl_seconds", "-1"],
    ["cache_ttl_seconds", "1.5"],
    ["cache_ttl_seconds", "1e3"],
    ["cache_ttl_seconds", "99999999999999999999"],
    ["log_retention_days", "0"],
    ["log_retention_days", "91"],
    ["log_retention_days", "1.5"],
    ["verify_user_emails", "TRUE"],
    ["verify_user_emails", "1"],
    ["storage_provider", "r2"],
    ["default_acl", "{broken"],
    ["default_acl", "null"],
    ["default_acl", '{"*":{"read":"yes"}}'],
    ["default_acl", '{"*":{"admin":true}}'],
  ])("%s の不正な値 %j はキー名だけのエラーにする", (key, raw) => {
    expect(() => decodeConfigValue(key, raw)).toThrow(
      new ConfigError(`設定 ${key} の値が不正です`),
    );
  });

  it("読み戻せない値は保存用に変換しない", () => {
    expect(() => encodeConfigValue("cache_ttl_seconds", Number.NaN)).toThrow(
      ConfigError,
    );
    expect(() => encodeConfigValue("cache_ttl_seconds", 59)).toThrow(
      ConfigError,
    );
    expect(() => encodeConfigValue("spreadsheet_id", "")).toThrow(ConfigError);
  });
});
