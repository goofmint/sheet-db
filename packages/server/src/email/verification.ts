import { ConfigError, getConfig, getSecret } from "../config/index.ts";
import type { Db } from "../db/index.ts";
import type { Bindings } from "../env.ts";
// index.ts を経由せず、必要なモジュールだけを読み込む
import { createEmailProviderFromEnv } from "./factory.ts";
import type { EmailMessage } from "./provider.ts";
import { createEmailToken } from "./tokens.ts";

const DEFAULT_APP_NAME = "SheetDB";

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char);

/** 確認メールの件名と本文を作る。 */
export function buildVerificationEmail({
  to,
  appName,
  link,
}: {
  to: string;
  appName: string;
  link: string;
}): EmailMessage {
  const intro = `${appName} にご登録いただきありがとうございます。次のリンクを開いて、メールアドレスを確認してください。`;
  const note =
    "リンクの有効期限は 1 時間です。心当たりが無い場合は、このメールを破棄してください。";
  const href = escapeHtml(link);
  return {
    to,
    subject: `${appName}: メールアドレスの確認`,
    text: `${intro}\n\n${link}\n\n${note}\n`,
    html: `<p>${escapeHtml(intro)}</p><p><a href="${href}">${href}</a></p><p>${note}</p>`,
  };
}

/**
 * 確認用のトークンを発行し、リンクをメールで送る（設計 §6.3）。
 * `public_url` か送信元の設定が足りなければ、トークンを発行せずに例外を投げる。
 */
export async function sendVerificationEmail(
  db: Db,
  env: Bindings,
  { userObjectId, email }: { userObjectId: string; email: string },
): Promise<void> {
  const [publicUrl, appName, emailFrom] = await Promise.all([
    getConfig(db, env, "public_url"),
    getConfig(db, env, "app_name"),
    getConfig(db, env, "email_from"),
  ]);
  if (publicUrl === undefined) {
    throw new ConfigError("設定 public_url が設定されていません");
  }
  const provider = createEmailProviderFromEnv(env, {
    ...(emailFrom !== undefined && { email_from: emailFrom }),
    ...(appName !== undefined && { app_name: appName }),
  });
  const appId = encodeURIComponent(getSecret(env, "APPLICATION_ID"));
  const token = await createEmailToken(db, { userObjectId, kind: "verify" });
  await provider.send(
    buildVerificationEmail({
      to: email,
      appName: appName ?? DEFAULT_APP_NAME,
      link: `${publicUrl.replace(/\/+$/, "")}/apps/${appId}/verify_email?token=${token}`,
    }),
  );
}
