/** 保存するファイルの本文。 */
export type StorageBody =
  ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array<ArrayBuffer>;

export interface PutOptions {
  /** 配信時の Content-Type。 */
  contentType: string;
  /** 本文の正確なバイト数。ストリームは長さを持たないため必須とする。 */
  size: number;
}

export interface StoredFile {
  /** ストレージ直結の配信 URL。`_Files.url` に保存する。 */
  url: string;
}

/**
 * ファイルの保存先の抽象（設計 §7）。失敗時は `StorageError`。
 *
 * `key` は `hashedFileName()` が返すハッシュ名で、`_Files` の `name` と
 * `storageKey` に当たる。配信は常にストレージ直結の URL で行うため、
 * 本文を読み出す操作は持たない。
 */
export interface StorageProvider {
  /** 本文を保存する。解決した時点で `url` から取得できること。 */
  put(key: string, body: StorageBody, options: PutOptions): Promise<StoredFile>;
  /** ファイルを削除する。既に存在しない場合も成功として扱う。 */
  delete(key: string): Promise<void>;
  /** 通信せずに配信 URL を組み立てる。保存済みのファイルには `_Files.url` を使う。 */
  publicUrl(key: string): string;
}
