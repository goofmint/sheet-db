import { html } from "hono/html";
import { ConfigError, getConfig, getSecret } from "../config/index.ts";
import type { Db } from "../db/index.ts";
import type { EmailTokenKind } from "../db/schema.ts";
import type { Bindings } from "../env.ts";
// index.ts を経由せず、必要なモジュールだけを読み込む
import { createEmailProviderFromEnv } from "./factory.ts";
import type { EmailMessage } from "./provider.ts";
import { createEmailToken, revokeUserEmailTokens } from "./tokens.ts";

const DEFAULT_APP_NAME = "SheetDB";

/** 種別ごとの、リンク先のパスと文面。 */
const TEMPLATES: Record<
  EmailTokenKind,
  { path: string; subject: string; intro: string }
> = {
  reset: {
    path: "request_password_reset",
    subject: "パスワードの再設定",
    intro:
      "パスワードの再設定を受け付けました。次のリンクを開いて、新しいパスワードを設定してください。",
  },
  verify: {
    path: "verify_email",
    subject: "メールアドレスの確認",
    intro: "次のリンクを開いて、メールアドレスを確認してください。",
  },
};
const NOTE =
  "リンクの有効期限は 1 時間で、1 回だけ使えます。心当たりが無い場合は、このメールを破棄してください。";

export interface TokenEmailOptions {
  to: string;
  appName: string;
  /** トークンを含むリンク。 */
  link: string;
}

/** トークン付きリンクを知らせるメールを作る。 */
export async function buildTokenEmail(
  kind: EmailTokenKind,
  { to, appName, link }: TokenEmailOptions,
): Promise<EmailMessage> {
  const { subject, intro } = TEMPLATES[kind];
  const body = await html`<p>${appName}</p>
    <p>${intro}</p>
    <p><a href="${link}">${link}</a></p>
    <p>${NOTE}</p>`;
  return {
    to,
    subject: `${appName}: ${subject}`,
    text: `${appName}\n\n${intro}\n\n${link}\n\n${NOTE}\n`,
    html: body.toString(),
  };
}

/** メールの宛先になるユーザー。 */
export interface EmailRecipient {
  userObjectId: string;
  email: string;
}

/**
 * 同じ種別の古いトークンを失効させて新しく発行し、リンクをメールで送る（設計 §6.3）。
 * `public_url` か送信元の設定が足りなければ、トークンを変更せずに例外を投げる。
 */
async function sendTokenEmail(
  db: Db,
  env: Bindings,
  kind: EmailTokenKind,
  { userObjectId, email }: EmailRecipient,
): Promise<void> {
  const [publicUrl, appName, emailFrom] = await Promise.all([
    getConfig(db, env, "public_url"),
    getConfig(db, env, "app_name"),
    getConfig(db, env, "email_from"),
  ]);
  if (!publicUrl) {
    throw new ConfigError("設定 public_url が設定されていません");
  }
  const provider = createEmailProviderFromEnv(env, {
    ...(emailFrom !== undefined && { email_from: emailFrom }),
    ...(appName !== undefined && { app_name: appName }),
  });
  const base = publicUrl.replace(/\/+$/, "");
  const appId = encodeURIComponent(getSecret(env, "APPLICATION_ID"));

  await revokeUserEmailTokens(db, userObjectId, kind);
  const token = await createEmailToken(db, { userObjectId, kind, email });
  await provider.send(
    await buildTokenEmail(kind, {
      to: email,
      appName: appName ?? DEFAULT_APP_NAME,
      link: `${base}/apps/${appId}/${TEMPLATES[kind].path}?token=${token}`,
    }),
  );
}

/** パスワード再設定用のリンクを送る。 */
export const sendPasswordResetEmail = (
  db: Db,
  env: Bindings,
  recipient: EmailRecipient,
) => sendTokenEmail(db, env, "reset", recipient);

/** メールアドレス確認用のリンクを送る。 */
export const sendVerificationEmail = (
  db: Db,
  env: Bindings,
  recipient: EmailRecipient,
) => sendTokenEmail(db, env, "verify", recipient);
