/**
 * 設定が足りず、メールを送信できないことを表す。
 * メッセージに含めてよいのは設定キー名だけで、値は含めない。
 */
export class EmailDisabledError extends Error {
  override readonly name = "EmailDisabledError";
}

/**
 * メールの送信に失敗したことを表す。
 * 送信基盤の例外は宛先を含みうるため、メッセージにも cause にも引き継がず、
 * 分類用のコードだけを残す。
 */
export class EmailSendError extends Error {
  override readonly name = "EmailSendError";

  constructor(
    /** 送信基盤のエラーコード（`E_RATE_LIMIT_EXCEEDED` など）。不明なら undefined。 */
    readonly code?: string,
  ) {
    super("メールを送信できません");
  }
}

/**
 * D1 `email_tokens` の操作に失敗したことを表す。
 * Drizzle のエラーはバインド値（トークン）を含むため、メッセージにも cause にも含めない。
 */
export class EmailTokenStoreError extends Error {
  override readonly name = "EmailTokenStoreError";

  constructor() {
    super("メールトークンを操作できません");
  }
}
