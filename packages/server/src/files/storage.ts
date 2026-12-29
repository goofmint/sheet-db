import type { ResolvedConfig } from "@sheetdb/shared";
import type { Bindings } from "../env.ts";
import {
  createStorageProviderFromConfig,
  type StorageProvider,
} from "../storage/index.ts";

type FileStorageFactory = (
  config: ResolvedConfig,
  env: Bindings,
) => StorageProvider;

let factory: FileStorageFactory = createStorageProviderFromConfig;

/** 保存先の作成を差し替える。引数を省略すると既定に戻る。テスト専用。 */
export function setFileStorageFactory(
  override: FileStorageFactory = createStorageProviderFromConfig,
): void {
  factory = override;
}

/** `config.storage_provider` の保存先を返す。設定の不足は `StorageError`。 */
export const getFileStorage: FileStorageFactory = (config, env) =>
  factory(config, env);
