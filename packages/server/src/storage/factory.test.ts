import type { StorageProviderName } from "@sheetdb/shared";
import { describe, expect, it } from "vitest";
import { createStorageProviderFromConfig, StorageError } from "./index.ts";

const catchError = (run: () => unknown): unknown => {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
};

describe("createStorageProviderFromConfig", () => {
  it.each(["s3", "google_drive"] as const)(
    "%s は未対応のエラーにする",
    (storage_provider) => {
      const error = catchError(() =>
        createStorageProviderFromConfig({ storage_provider }, {}),
      );

      expect(error).toBeInstanceOf(StorageError);
      expect(error).toMatchObject({ code: "not_implemented" });
    },
  );

  it("未知の保存先は not_configured にする", () => {
    const storage_provider = "unknown" as StorageProviderName;

    expect(
      catchError(() =>
        createStorageProviderFromConfig({ storage_provider }, {}),
      ),
    ).toMatchObject({
      name: "StorageError",
      code: "not_configured",
      message: "ファイルストレージが設定されていません (storage_provider)",
    });
  });
});
