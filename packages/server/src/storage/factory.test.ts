import type { StorageProviderName } from "@sheetdb/shared";
import { describe, expect, it } from "vitest";
import {
  createStorageProviderFromConfig,
  S3StorageProvider,
  type StorageConfig,
  type StorageEnv,
} from "./index.ts";

const KEY = "0a".repeat(32);
const config: StorageConfig = {
  storage_provider: "s3",
  s3_endpoint: "https://s3.example.com",
  s3_bucket: "files",
  s3_region: "ap-northeast-1",
};
const env: StorageEnv = {
  S3_ACCESS_KEY_ID: "dummy-id",
  S3_SECRET_ACCESS_KEY: "dummy-secret",
};
const R2 = "https://dummy.r2.cloudflarestorage.com";

/** 指定したキーを除いた設定を返す。 */
const without = (...keys: (keyof StorageConfig)[]) =>
  Object.fromEntries(
    Object.entries(config).filter(([k]) => !keys.some((key) => key === k)),
  ) as unknown as StorageConfig;

const errorOf = (c: StorageConfig, e: StorageEnv): unknown => {
  try {
    createStorageProviderFromConfig(c, e);
  } catch (error) {
    return error;
  }
  return undefined;
};

describe("createStorageProviderFromConfig", () => {
  it("s3 の設定と Secret から S3StorageProvider を作る", () => {
    const storage = createStorageProviderFromConfig(config, env);

    expect(storage).toBeInstanceOf(S3StorageProvider);
    expect(storage.publicUrl(KEY)).toBe(`https://s3.example.com/files/${KEY}`);
  });

  it("R2 では s3_public_base_url を配信 URL に使う", () => {
    const storage = createStorageProviderFromConfig(
      {
        ...config,
        s3_endpoint: R2,
        s3_region: "auto",
        s3_public_base_url: "https://files.example.com",
      },
      env,
    );

    expect(storage.publicUrl(KEY)).toBe(`https://files.example.com/${KEY}`);
  });

  it.each<[StorageConfig, StorageEnv, string]>([
    [without("s3_endpoint"), env, "s3_endpoint"],
    [{ ...config, s3_endpoint: "s3.example.com" }, env, "s3_endpoint"],
    [{ ...config, s3_endpoint: "ftp://s3.example.com" }, env, "s3_endpoint"],
    [{ ...config, s3_public_base_url: "not-a-url" }, env, "s3_public_base_url"],
    [{ ...config, s3_endpoint: "https://s3.example.com?" }, env, "s3_endpoint"],
    [
      { ...config, s3_public_base_url: "https://cdn.example.com/#a" },
      env,
      "s3_public_base_url",
    ],
    [{ ...config, s3_endpoint: R2 }, env, "s3_public_base_url"],
    [
      without("s3_bucket", "s3_region"),
      { S3_ACCESS_KEY_ID: "" },
      "s3_bucket, s3_region, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY",
    ],
  ])("設定の不足はキー名だけのエラーにする (%#)", (c, e, keys) => {
    expect(errorOf(c, e)).toMatchObject({
      name: "StorageError",
      code: "not_configured",
      message: `ファイルストレージが設定されていません (${keys})`,
    });
  });

  it("google_drive は未対応のエラーにする", () => {
    expect(errorOf({ storage_provider: "google_drive" }, {})).toMatchObject({
      name: "StorageError",
      code: "not_implemented",
    });
  });

  it("未知の保存先は not_configured にする", () => {
    const storage_provider = "unknown" as StorageProviderName;

    expect(errorOf({ storage_provider }, {})).toMatchObject({
      code: "not_configured",
      message: "ファイルストレージが設定されていません (storage_provider)",
    });
  });
});
