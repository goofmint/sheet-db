import type { ResolvedConfig, StorageProviderName } from "@sheetdb/shared";
import { z } from "zod";
import type { Bindings } from "../env.ts";
import { getGoogleTokenProvider } from "../google/index.ts";
import { StorageError } from "./errors.ts";
import { GoogleDriveStorageProvider } from "./google-drive.ts";
import type { StorageProvider } from "./provider.ts";
import { S3StorageProvider } from "./s3.ts";

/** 保存先の選択と接続に使う設定。`getAllConfig()` の結果をそのまま渡せる。 */
export type StorageConfig = Pick<
  ResolvedConfig,
  | "storage_provider"
  | "s3_endpoint"
  | "s3_bucket"
  | "s3_region"
  | "s3_public_base_url"
  | "google_drive_folder_id"
  | "google_refresh_token"
>;

/** 保存先への接続に使う Secret。 */
export type StorageEnv = Pick<
  Bindings,
  | "S3_ACCESS_KEY_ID"
  | "S3_SECRET_ACCESS_KEY"
  | "GOOGLE_CLIENT_ID"
  | "GOOGLE_CLIENT_SECRET"
>;

type StorageProviderFactory = (
  config: StorageConfig,
  env: StorageEnv,
) => StorageProvider;

const text = z.string().min(1);
/** 後ろにパスを連結するため、クエリーとフラグメントは空でも認めない。 */
const httpUrl = z.url({ protocol: /^https?$/ }).regex(/^[^?#]*$/);
const s3Schema = z.object({
  s3_endpoint: httpUrl,
  s3_bucket: text,
  s3_region: text,
  s3_public_base_url: httpUrl.optional(),
  S3_ACCESS_KEY_ID: text,
  S3_SECRET_ACCESS_KEY: text,
});
const R2_API_HOST = /\.r2\.cloudflarestorage\.com$/;

const createS3: StorageProviderFactory = (config, env) => {
  const result = s3Schema.safeParse({ ...config, ...env });
  if (!result.success) {
    // 値が漏れないよう、不足または不正なキー名だけを伝える
    const keys = new Set(result.error.issues.map((i) => String(i.path[0])));
    throw new StorageError("not_configured", [...keys].join(", "));
  }
  const { data } = result;
  const { hostname } = new URL(data.s3_endpoint);
  if (data.s3_public_base_url === undefined && R2_API_HOST.test(hostname)) {
    // R2 の S3 API は匿名で読めないため、公開ドメインの指定が要る
    throw new StorageError("not_configured", "s3_public_base_url");
  }
  return new S3StorageProvider({
    endpoint: data.s3_endpoint,
    bucket: data.s3_bucket,
    region: data.s3_region,
    accessKeyId: data.S3_ACCESS_KEY_ID,
    secretAccessKey: data.S3_SECRET_ACCESS_KEY,
    publicBaseUrl: data.s3_public_base_url,
  });
};

const googleDriveSchema = z.object({
  /** 検索式に埋め込むため、Drive の ID に使われる文字だけを認める。 */
  google_drive_folder_id: z.string().regex(/^[A-Za-z0-9_-]+$/),
  google_refresh_token: text,
  GOOGLE_CLIENT_ID: text,
  GOOGLE_CLIENT_SECRET: text,
});

const createGoogleDrive: StorageProviderFactory = (config, env) => {
  const result = googleDriveSchema.safeParse({ ...config, ...env });
  if (!result.success) {
    // 値が漏れないよう、不足または不正なキー名だけを伝える
    const keys = new Set(result.error.issues.map((i) => String(i.path[0])));
    throw new StorageError("not_configured", [...keys].join(", "));
  }
  const { data } = result;
  return new GoogleDriveStorageProvider({
    folderId: data.google_drive_folder_id,
    getTokenProvider: () =>
      getGoogleTokenProvider({
        clientId: data.GOOGLE_CLIENT_ID,
        clientSecret: data.GOOGLE_CLIENT_SECRET,
        refreshToken: data.google_refresh_token,
      }),
  });
};

const FACTORIES = new Map<StorageProviderName, StorageProviderFactory>([
  ["s3", createS3],
  ["google_drive", createGoogleDrive],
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
  if (!create) {
    throw new StorageError("not_configured", "storage_provider");
  }
  return create(config, env);
}
