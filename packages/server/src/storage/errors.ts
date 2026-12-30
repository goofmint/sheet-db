/**
 * - `not_configured`: 必要な設定または Secret が無い、または不正
 * - `size_mismatch`: 本文の長さが宣言された `size` と一致しない
 * - `invalid_key`: キーが `hashedFileName()` の形式でない
 * - `request_rejected`: 保存先が要求を拒否した（3xx / 4xx。権限やバケット名の誤りなど）
 * - `unavailable`: 保存先が一時的に応答できない（429 / 5xx）
 * - `network_error`: 保存先に接続できない、または通信が途切れた
 */
export type StorageErrorCode =
  | "not_configured"
  | "size_mismatch"
  | "invalid_key"
  | "request_rejected"
  | "unavailable"
  | "network_error";

const MESSAGES: Record<StorageErrorCode, string> = {
  not_configured: "ファイルストレージが設定されていません",
  size_mismatch: "ファイルの長さが宣言されたサイズと一致しません",
  invalid_key: "ストレージ上のファイル名の形式が不正です",
  request_rejected: "ファイルストレージが要求を拒否しました",
  unavailable: "ファイルストレージが一時的に利用できません",
  network_error: "ファイルストレージに接続できません",
};

/**
 * ファイルストレージの操作に失敗したことを表す。
 * 鍵・署名・ファイル名・保存先の生の応答は、メッセージにも cause にも含めない。
 */
export class StorageError extends Error {
  override readonly name = "StorageError";
  readonly code: StorageErrorCode;
  /** 失敗した応答の HTTP ステータス。HTTP エラー以外の失敗では undefined。 */
  readonly status: number | undefined;
  /** Google Drive が返したエラーコード（例: `rateLimitExceeded`）。 */
  readonly reason: string | undefined;

  /**
   * `detail` に渡してよいのは設定キー名と Secret 名だけ。
   * `status` は保存先が返した HTTP ステータス、`reason` は形を確かめたエラーコード。
   */
  constructor(
    code: StorageErrorCode,
    detail?: string,
    status?: number,
    reason?: string,
  ) {
    const note = detail ?? status;
    super(MESSAGES[code] + (note === undefined ? "" : ` (${note})`));
    this.code = code;
    this.status = status;
    this.reason = reason;
  }
}
