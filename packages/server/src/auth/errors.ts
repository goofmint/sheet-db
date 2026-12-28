/**
 * ランタイムがパスワードの鍵導出を拒否したことを表す（反復回数の上限超過など）。
 * パスワード・ソルト・ハッシュは、メッセージにも cause にも含めない。
 */
export class PasswordHashError extends Error {
  override readonly name = "PasswordHashError";

  constructor() {
    super("パスワードハッシュを計算できません");
  }
}

/**
 * D1 `sessions` の操作に失敗したことを表す。
 * Drizzle のエラーはバインド値（トークン）を含むため、メッセージにも cause にも含めない。
 */
export class SessionStoreError extends Error {
  override readonly name = "SessionStoreError";

  constructor() {
    super("セッションを操作できません");
  }
}
