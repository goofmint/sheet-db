import { PARSE_ERROR_CODES, type ResolvedConfig } from "@sheetdb/shared";
import { aclToColumns, mergeAclColumns } from "../acl/index.ts";
import { getSheetWriter, type SheetWriterClient } from "../do/index.ts";
import type { Bindings } from "../env.ts";
import { fileSaveError, ParseError, validationError } from "../errors/index.ts";
import { logError } from "../log/index.ts";
import { generateObjectId } from "../parse/index.ts";
import {
  hashedFileName,
  sanitizeOriginalName,
  type StorageProvider,
  type StoredFile,
} from "../storage/index.ts";
import type { FileBody } from "./body.ts";
import { getFileStorage } from "./storage.ts";

export const FILES_SHEET = "_Files";

export interface UploadInput extends FileBody {
  /** クライアントが指定したファイル名。 */
  fileName: string;
  contentType: string;
  /** アップロードしたユーザーの objectId。マスターキーなら undefined。 */
  ownerObjectId: string | undefined;
}

export interface UploadedFile extends StoredFile {
  /** ハッシュ化したファイル名。 */
  name: string;
}

/**
 * ファイルをストレージに保存し、`_Files` に記録する（設計 §7）。
 * サイズの上限は呼び出し側で確かめておくこと。
 * 保存か記録に失敗したら、もう一方を取り消して 130 を投げる。
 */
export async function uploadFile(
  env: Bindings,
  config: ResolvedConfig,
  { fileName, contentType, body, size, ownerObjectId }: UploadInput,
): Promise<UploadedFile> {
  const originalName = sanitizeOriginalName(fileName);
  if (originalName === "") throw validationError("Invalid file name.");
  if (size === 0) throw fileSaveError("File is empty.");

  // 設定の誤りでファイルだけが残らないよう、保存の前に準備を済ませる
  const storage = getFileStorage(config, env);
  const writer = await getSheetWriter(env);
  // 配信 URL の一覧を他人に見せないよう、`default_acl` は使わない（設計 §2.5）
  const acl = aclToColumns(
    ownerObjectId === undefined ? {} : { [ownerObjectId]: { read: true } },
  );
  const objectId = generateObjectId();
  const name = await hashedFileName(objectId, fileName);

  let url: string;
  try {
    ({ url } = await storage.put(name, body, { contentType, size }));
  } catch (error) {
    logError("file_upload_failed", error);
    await deleteQuietly(storage, name);
    throw fileSaveError();
  }

  const values = {
    name,
    originalName,
    url,
    size,
    contentType,
    storageKey: name,
    provider: config.storage_provider,
  };
  try {
    await writer.createRow(FILES_SHEET, mergeAclColumns(values, acl), {
      // クライアントのフィールドではないため、`allow_add_column_via_api` は適用しない
      allowAddColumn: true,
      objectId,
    });
  } catch (error) {
    logError("file_upload_failed", error);
    if (await ensureNoRow(writer, objectId, error)) {
      await deleteQuietly(storage, name);
    }
    throw fileSaveError();
  }
  return { url, name };
}

/** 元の失敗を応答するため、取り消しの失敗はログにだけ残す。 */
async function deleteQuietly(
  storage: StorageProvider,
  key: string,
): Promise<void> {
  try {
    await storage.delete(key);
  } catch (error) {
    logError("file_cleanup_failed", error);
  }
}

/**
 * 行の追加に失敗した後、行が残っていない状態にする。残っていないと確かめられれば true。
 * 内部エラーでは、Sheets の応答だけが失われて行が書かれている場合がある。
 */
async function ensureNoRow(
  writer: SheetWriterClient,
  objectId: string,
  cause: unknown,
): Promise<boolean> {
  const rejected =
    cause instanceof ParseError &&
    cause.code !== PARSE_ERROR_CODES.InternalServerError;
  if (rejected) return true;
  try {
    await writer.deleteRow(FILES_SHEET, objectId);
    return true;
  } catch (error) {
    if (
      error instanceof ParseError &&
      error.code === PARSE_ERROR_CODES.ObjectNotFound
    ) {
      return true;
    }
    logError("file_cleanup_failed", error);
    return false;
  }
}
