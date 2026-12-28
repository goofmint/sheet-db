import type { ResolvedConfig, StorageProviderName } from "@sheetdb/shared";
import type { Bindings } from "../env.ts";
import { StorageError } from "./errors.ts";
import type { StorageProvider } from "./provider.ts";

/** 保存先の選択と接続に使う設定。`getAllConfig()` の結果をそのまま渡せる。 */
export type StorageConfig = Pick<
  ResolvedConfig,
  | "storage_provider"
  | "s3_endpoint"
  | "s3_bucket"
  | "s3_region"
  | "s3_public_base_url"
  | "google_drive_folder_id"
>;

/** 保存先への接続に使う Secret。 */
export type StorageEnv = Pick<
  Bindings,
  "S3_ACCESS_KEY_ID" | "S3_SECRET_ACCESS_KEY"
>;

type StorageProviderFactory = (
  config: StorageConfig,
  env: StorageEnv,
) => StorageProvider;

const notImplemented: StorageProviderFactory = ({ storage_provider }) => {
  throw new StorageError("not_implemented", storage_provider);
};

const FACTORIES = new Map<StorageProviderName, StorageProviderFactory>([
  ["s3", notImplemented], // T7-2
  ["google_drive", notImplemented], // T7-3
]);

/**
 * 設定 `storage_provider` に対応するストレージを返す。
 * 未知の保存先や設定の不足は `StorageError`（`not_configured`）。
 */
export function createStorageProviderFromConfig(
  config: StorageConfig,
  env: StorageEnv,
): StorageProvider {
  const create = FACTORIES.get(config.storage_provider);
  if (!create) throw new StorageError("not_configured", "storage_provider");
  return create(config, env);
}
