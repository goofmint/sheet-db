import {
  CACHE_TTL_SECONDS_RANGE,
  LOG_LEVELS,
  LOG_RETENTION_DAYS_RANGE,
  STORAGE_PROVIDERS,
  type ConfigKey,
  type ConfigValueTypes,
} from "@sheetdb/shared";
import { z } from "zod";
import { ConfigError } from "./errors.ts";

const text = z.string().min(1);
const integer = z.string().regex(/^\d+$/).transform(Number).pipe(z.int());
const boolean = z.enum(["true", "false"]).transform((v) => v === "true");
const flag = z.boolean().exactOptional();
const acl = z
  .string()
  .transform((value, ctx): unknown => {
    try {
      return JSON.parse(value);
    } catch {
      ctx.addIssue({ code: "custom", message: "invalid JSON" });
      return z.NEVER;
    }
  })
  .pipe(
    z.record(
      z.string(),
      z.strictObject({ read: flag, write: flag, update: flag, delete: flag }),
    ),
  );

/** `configs.value` の文字列からキーごとの型への変換（設計 §8.3）。 */
const DECODERS: { [K in ConfigKey]: z.ZodType<ConfigValueTypes[K], string> } = {
  spreadsheet_id: text,
  google_refresh_token: text,
  cache_ttl_seconds: integer.pipe(
    z.int().min(CACHE_TTL_SECONDS_RANGE.min).max(CACHE_TTL_SECONDS_RANGE.max),
  ),
  allow_create_sheet_via_api: boolean,
  allow_add_column_via_api: boolean,
  default_acl: acl,
  session_ttl_seconds: integer,
  query_limit_max: integer,
  max_file_size_bytes: integer,
  storage_provider: z.enum(STORAGE_PROVIDERS),
  s3_endpoint: text,
  s3_bucket: text,
  s3_region: text,
  s3_public_base_url: text,
  email_from: text,
  app_name: text,
  public_url: text,
  verify_user_emails: boolean,
  google_drive_folder_id: text,
  google_api_key: text,
  google_project_number: z.string().regex(/^\d+$/),
  require_rest_api_key: boolean,
  rate_limit_enabled: boolean,
  log_level: z.enum(LOG_LEVELS),
  log_retention_days: integer.pipe(
    z.int().min(LOG_RETENTION_DAYS_RANGE.min).max(LOG_RETENTION_DAYS_RANGE.max),
  ),
  auth0_domain: text,
  auth0_client_id: text,
  setup_token_hash: text,
  setup_token_expires_at: integer,
  setup_oauth_state_hash: text,
  setup_completed_at: integer,
};

/** 保存用の文字列（暗号化前・復号後）を型付きの値に変換する。 */
export function decodeConfigValue<K extends ConfigKey>(
  key: K,
  raw: string,
): ConfigValueTypes[K] {
  const result = DECODERS[key].safeParse(raw);
  if (!result.success) {
    // 値が漏れないよう、Zod のエラーは引き継がない
    throw new ConfigError(`設定 ${key} の値が不正です`);
  }
  return result.data;
}

/** 型付きの値を保存用の文字列に変換する。読み戻せない値は ConfigError。 */
export function encodeConfigValue<K extends ConfigKey>(
  key: K,
  value: ConfigValueTypes[K],
): string {
  const raw = typeof value === "object" ? JSON.stringify(value) : String(value);
  decodeConfigValue(key, raw);
  return raw;
}
