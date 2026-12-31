/**
 * - `refresh_token_revoked`: リフレッシュトークンが失効・取り消し済み。再認可が必要
 * - `token_request_rejected`: クライアント情報の誤りなどで Google が要求を拒否した
 * - `token_endpoint_unavailable`: 429 / 5xx / 通信エラーが再試行後も続いた
 * - `invalid_token_response`: 成功応答を解釈できない
 * - `authorization_code_rejected`: 認可コードが不正・使用済み・期限切れ
 * - `scope_not_granted`: 同意画面で必要なスコープが許可されなかった
 * - `refresh_token_missing`: 認可の応答にリフレッシュトークンが無い
 */
export type GoogleAuthErrorCode =
  | "refresh_token_revoked"
  | "token_request_rejected"
  | "token_endpoint_unavailable"
  | "invalid_token_response"
  | "authorization_code_rejected"
  | "scope_not_granted"
  | "refresh_token_missing";

const MESSAGES: Record<GoogleAuthErrorCode, string> = {
  refresh_token_revoked:
    "Google のリフレッシュトークンが失効しています。再認可してください",
  token_request_rejected: "Google がアクセストークンの取得を拒否しました",
  token_endpoint_unavailable: "Google のトークンエンドポイントを利用できません",
  invalid_token_response: "Google のトークン応答が不正です",
  authorization_code_rejected: "Google の認可コードが無効です",
  scope_not_granted: "Google Drive へのアクセスが許可されていません",
  refresh_token_missing: "Google がリフレッシュトークンを返しませんでした",
};

/**
 * アクセストークンの取得に失敗したことを表す。
 * トークン・シークレット・Google の生の応答は、メッセージにも cause にも含めない。
 */
export class GoogleAuthError extends Error {
  override readonly name = "GoogleAuthError";
  readonly code: GoogleAuthErrorCode;
  /** Google が返した OAuth エラーコード（例: `invalid_client`）。 */
  readonly googleError: string | undefined;
  /** 失敗した応答の HTTP ステータス。応答を受け取れなければ undefined。 */
  readonly status: number | undefined;

  constructor(
    code: GoogleAuthErrorCode,
    googleError?: string,
    status?: number,
  ) {
    super(MESSAGES[code] + (googleError ? ` (${googleError})` : ""));
    this.code = code;
    this.googleError = googleError;
    this.status = status;
  }
}
