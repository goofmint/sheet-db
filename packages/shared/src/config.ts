/** ファイルの保存先（設計 §7）。 */
export const STORAGE_PROVIDERS = ["s3", "google_drive"] as const;
export type StorageProviderName = (typeof STORAGE_PROVIDERS)[number];

/** ログの重要度。低い順（設計 §10）。 */
export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

/** Parse 形式 ACL の 1 主体分。`update` / `delete` は SheetDB 拡張（設計 §3.1）。 */
export interface ParseAclEntry {
  readonly read?: boolean;
  readonly write?: boolean;
  readonly update?: boolean;
  readonly delete?: boolean;
}

/** Parse 形式の ACL。キーは `*`、ユーザーの objectId、`role:<グループ名>`。 */
export type ParseAcl = Readonly<Record<string, ParseAclEntry>>;

/** D1 `configs` に保存する設定のキー（設計 §8.3）。 */
export const CONFIG_KEYS = [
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
] as const;
export type ConfigKey = (typeof CONFIG_KEYS)[number];

/** 既定値を持つ設定とその値（設計 §8.3）。ここに無いキーは未設定になりうる。 */
export const CONFIG_DEFAULTS = {
  cache_ttl_seconds: 1800,
  allow_create_sheet_via_api: true,
  allow_add_column_via_api: true,
  default_acl: { "*": { read: true, write: true } },
  session_ttl_seconds: 31_536_000,
  query_limit_max: 1000,
  max_file_size_bytes: 52_428_800,
  storage_provider: "s3",
  verify_user_emails: false,
  require_rest_api_key: false,
  rate_limit_enabled: true,
  log_level: "info",
  log_retention_days: 7,
} as const satisfies Partial<ConfigValueTypes>;
export type ConfigKeyWithDefault = keyof typeof CONFIG_DEFAULTS;

/** `cache_ttl_seconds` に設定できる範囲（設計 §8.3）。 */
export const CACHE_TTL_SECONDS_RANGE = { min: 60, max: 86_400 } as const;

/** `log_retention_days` に設定できる範囲（設計 §8.3）。 */
export const LOG_RETENTION_DAYS_RANGE = { min: 1, max: 90 } as const;

/** 文字列以外の値を取る設定の型。 */
interface NonStringConfigValues {
  cache_ttl_seconds: number;
  allow_create_sheet_via_api: boolean;
  allow_add_column_via_api: boolean;
  default_acl: ParseAcl;
  session_ttl_seconds: number;
  query_limit_max: number;
  max_file_size_bytes: number;
  storage_provider: StorageProviderName;
  verify_user_emails: boolean;
  require_rest_api_key: boolean;
  setup_token_expires_at: number;
  setup_completed_at: number;
  rate_limit_enabled: boolean;
  log_level: LogLevel;
  log_retention_days: number;
}

/** 設定キーごとの（復号・デコード後の）値の型。 */
export type ConfigValueTypes = {
  [K in ConfigKey]: K extends keyof NonStringConfigValues
    ? NonStringConfigValues[K]
    : string;
};

/** 既定値を適用した後の設定。既定値の無いキーだけが省略されうる。 */
export type ResolvedConfig = Pick<ConfigValueTypes, ConfigKeyWithDefault> &
  Partial<Omit<ConfigValueTypes, ConfigKeyWithDefault>>;

/** D1 に暗号化して保存し、ログやレスポンスに出してはならない設定。 */
export const ENCRYPTED_CONFIG_KEYS = [
  "google_refresh_token",
] as const satisfies readonly ConfigKey[];
export type EncryptedConfigKey = (typeof ENCRYPTED_CONFIG_KEYS)[number];

/** Workers Secret の名前（設計 §8.3）。 */
export const SECRET_NAMES = [
  "APPLICATION_ID",
  "MASTER_KEY",
  "REST_API_KEY",
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "CONFIG_ENCRYPTION_KEY",
  "S3_ACCESS_KEY_ID",
  "S3_SECRET_ACCESS_KEY",
] as const;
export type SecretName = (typeof SECRET_NAMES)[number];

/** 文字列が既知の設定キーかどうかを返す。 */
export function isConfigKey(value: string): value is ConfigKey {
  return (CONFIG_KEYS as readonly string[]).includes(value);
}

/** 暗号化して保存する設定キーかどうかを返す。 */
export function isEncryptedConfigKey(
  value: string,
): value is EncryptedConfigKey {
  return (ENCRYPTED_CONFIG_KEYS as readonly string[]).includes(value);
}
