import { describe, expect, expectTypeOf, it } from "vitest";
import {
  CACHE_TTL_SECONDS_RANGE,
  CONFIG_DEFAULTS,
  CONFIG_KEYS,
  SECRET_NAMES,
  STORAGE_PROVIDERS,
  isConfigKey,
  isEncryptedConfigKey,
  type ConfigValueTypes,
  type ResolvedConfig,
} from "./index.ts";

describe("設定の定数", () => {
  it("設計 §8.3 の設定キーと一致する", () => {
    expect(CONFIG_KEYS).toEqual([
      "spreadsheet_id",
      "google_refresh_token",
      "cache_ttl_seconds",
      "allow_create_sheet_via_api",
      "allow_add_column_via_api",
      "default_acl",
      "session_ttl_seconds",
      "query_limit_max",
      "max_file_size_bytes",
      "storage_provider",
      "s3_endpoint",
      "s3_bucket",
      "s3_region",
      "s3_public_base_url",
      "email_from",
      "app_name",
      "public_url",
      "verify_user_emails",
      "google_drive_folder_id",
      "google_api_key",
      "google_project_number",
      "require_rest_api_key",
      "rate_limit_enabled",
      "log_level",
      "log_retention_days",
      "auth0_domain",
      "auth0_client_id",
      "setup_token_hash",
      "setup_token_expires_at",
      "setup_oauth_state_hash",
      "setup_completed_at",
    ]);
  });

  it("設計 §8.3 の既定値と一致する", () => {
    expect(CONFIG_DEFAULTS).toEqual({
      cache_ttl_seconds: 1800,
      allow_create_sheet_via_api: true,
      allow_add_column_via_api: true,
      default_acl: { "*": { read: true, write: true } },
      session_ttl_seconds: 31536000,
      query_limit_max: 1000,
      max_file_size_bytes: 52428800,
      storage_provider: "s3",
      verify_user_emails: false,
      require_rest_api_key: false,
      rate_limit_enabled: true,
      log_level: "info",
      log_retention_days: 7,
    });
  });

  it("cache_ttl_seconds の範囲は設計 §8.3 と一致し、既定値を含む", () => {
    expect(CACHE_TTL_SECONDS_RANGE).toEqual({ min: 60, max: 86400 });
    expect(CONFIG_DEFAULTS.cache_ttl_seconds).toBeGreaterThanOrEqual(60);
    expect(CONFIG_DEFAULTS.cache_ttl_seconds).toBeLessThanOrEqual(86400);
  });

  it("設計 §8.3 の Secret 名と §7 の保存先に一致する", () => {
    expect(SECRET_NAMES).toEqual([
      "APPLICATION_ID",
      "MASTER_KEY",
      "REST_API_KEY",
      "GOOGLE_CLIENT_ID",
      "GOOGLE_CLIENT_SECRET",
      "CONFIG_ENCRYPTION_KEY",
      "S3_ACCESS_KEY_ID",
      "S3_SECRET_ACCESS_KEY",
    ]);
    expect(STORAGE_PROVIDERS).toEqual(["s3", "google_drive"]);
  });

  it("キーごとの値の型を導出する", () => {
    expectTypeOf<
      ConfigValueTypes["cache_ttl_seconds"]
    >().toEqualTypeOf<number>();
    expectTypeOf<ConfigValueTypes["spreadsheet_id"]>().toEqualTypeOf<string>();
    expectTypeOf<ResolvedConfig["storage_provider"]>().toEqualTypeOf<
      "s3" | "google_drive"
    >();
    expectTypeOf<ResolvedConfig["app_name"]>().toEqualTypeOf<
      string | undefined
    >();
  });
});

describe("isConfigKey", () => {
  it.each(CONFIG_KEYS)("%s を設定キーと判定する", (key) => {
    expect(isConfigKey(key)).toBe(true);
  });

  it.each(["MASTER_KEY", "unknown", "toString", ""])(
    "%j を設定キーと判定しない",
    (key) => {
      expect(isConfigKey(key)).toBe(false);
    },
  );
});

describe("isEncryptedConfigKey", () => {
  it("リフレッシュトークンだけを暗号化対象とする", () => {
    expect(CONFIG_KEYS.filter(isEncryptedConfigKey)).toEqual([
      "google_refresh_token",
    ]);
  });
});
