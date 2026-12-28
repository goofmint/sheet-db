/** 送信するメール。本文はテキストと HTML の両方を必須とする。 */
export interface EmailMessage {
  /** 宛先のメールアドレス（1 件、表示名なし）。 */
  to: string;
  subject: string;
  text: string;
  html: string;
}

/** メール送信の抽象（設計 §6.3）。 */
export interface EmailProvider {
  /** 実際に配送するか。false なら `send` は成功しても何も届かない。 */
  readonly delivers: boolean;
  /** 送信基盤が受け付けたら解決する。失敗時は `EmailSendError`。 */
  send(message: EmailMessage): Promise<void>;
}

/**
 * 配送せずに、渡されたメールを記録するだけの実装。テストとローカル開発で使う。
 * `messages` は宛先とトークンを含むため、ログやレスポンスに出さないこと。
 */
export class NoopEmailProvider implements EmailProvider {
  readonly delivers = false;
  readonly messages: EmailMessage[] = [];

  send(message: EmailMessage): Promise<void> {
    this.messages.push({ ...message });
    return Promise.resolve();
  }
}
