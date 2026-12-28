/**
 * - `unauthorized`: アクセストークンを取り直しても 401 だった
 * - `permission_denied`: スプレッドシートへの権限が無い
 * - `not_found`: スプレッドシート、または指定した名前のシートが無い
 * - `rate_limited`: クォータ超過（429 と一部の 403）が再試行後も続いた
 * - `server_error`: 5xx が再試行後も続いた
 * - `network_error`: 通信エラーやタイムアウトが再試行後も続いた
 * - `invalid_request`: その他の 4xx（範囲の誤り、シート名の重複など）
 * - `invalid_response`: 成功応答を解釈できない
 */
export type SheetsApiErrorReason =
  | "unauthorized"
  | "permission_denied"
  | "not_found"
  | "rate_limited"
  | "server_error"
  | "network_error"
  | "invalid_request"
  | "invalid_response";

const MESSAGES: Record<SheetsApiErrorReason, string> = {
  unauthorized: "Google Sheets API の認証に失敗しました",
  permission_denied: "スプレッドシートへのアクセスが拒否されました",
  not_found: "スプレッドシートまたはシートが見つかりません",
  rate_limited: "Google Sheets API のクォータを超過しました",
  server_error: "Google Sheets API でエラーが発生しました",
  network_error: "Google Sheets API に接続できません",
  invalid_request: "Google Sheets API が要求を拒否しました",
  invalid_response: "Google Sheets API の応答が不正です",
};

/**
 * Sheets API の呼び出しに失敗したことを表す。
 * アクセストークン・URL・セルの値・Google の生の応答は、メッセージにも cause にも含めない。
 */
export class SheetsApiError extends Error {
  override readonly name = "SheetsApiError";
  /** 失敗した応答の HTTP ステータス。HTTP エラー以外の失敗では undefined。 */
  readonly status: number | undefined;
  readonly reason: SheetsApiErrorReason;
  /** Google が返したエラーコード（例: `INVALID_ARGUMENT`）。 */
  readonly googleReason: string | undefined;

  constructor(
    reason: SheetsApiErrorReason,
    status?: number,
    googleReason?: string,
  ) {
    const detail = [status, googleReason].filter((v) => v !== undefined);
    super(MESSAGES[reason] + (detail.length ? ` (${detail.join(" ")})` : ""));
    this.reason = reason;
    this.status = status;
    this.googleReason = googleReason;
  }
}
