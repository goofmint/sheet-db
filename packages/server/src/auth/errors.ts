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
