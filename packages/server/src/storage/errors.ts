/**
 * - `not_configured`: 必要な設定または Secret が無い、または不正
 * - `not_implemented`: 選択された保存先にまだ対応していない
 * - `size_mismatch`: 本文の長さが宣言された `size` と一致しない
 */
export type StorageErrorCode =
  "not_configured" | "not_implemented" | "size_mismatch";

const MESSAGES: Record<StorageErrorCode, string> = {
  not_configured: "ファイルストレージが設定されていません",
  not_implemented: "このファイルストレージにはまだ対応していません",
  size_mismatch: "ファイルの長さが宣言されたサイズと一致しません",
};

/**
 * ファイルストレージの操作に失敗したことを表す。
 * 鍵・署名・ファイル名・保存先の生の応答は、メッセージにも cause にも含めない。
 */
export class StorageError extends Error {
  override readonly name = "StorageError";
  readonly code: StorageErrorCode;

  /** `detail` に渡してよいのは設定キー名と Secret 名だけ。 */
  constructor(code: StorageErrorCode, detail?: string) {
    super(MESSAGES[code] + (detail === undefined ? "" : ` (${detail})`));
    this.code = code;
  }
}
