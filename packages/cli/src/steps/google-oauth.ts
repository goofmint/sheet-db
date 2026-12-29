import type { ConfigDraft } from "../config/schema.ts";
import { resolveSecret } from "../prompts/secret.ts";
import type { SetupStep } from "./step.ts";

/** Google に登録するリダイレクト URI。workers.dev のサブドメインはまだ分からない。 */
export function oauthRedirectUri({
  customDomain,
  workerName,
}: Pick<ConfigDraft, "customDomain" | "workerName">): string {
  const host =
    customDomain ??
    `${workerName ?? "<Worker 名>"}.<アカウントのサブドメイン>.workers.dev`;
  return `https://${host}/setup/oauth/callback`;
}

function guide(config: ConfigDraft): string {
  const subdomainNote =
    config.customDomain === undefined
      ? "\n   <アカウントのサブドメイン> は、Cloudflare ダッシュボードの「Workers & Pages」で確認した値に置き換える"
      : "";
  return `Google Cloud コンソール（https://console.cloud.google.com/）で OAuth クライアントを作成してください。
1. プロジェクトを作成するか、既存のプロジェクトを選ぶ
2. 「API とサービス」→「ライブラリ」で Google Sheets API、Google Drive API、Google Picker API を有効にする
3. OAuth 同意画面を設定し、スコープ https://www.googleapis.com/auth/drive.file を追加する
   公開ステータスが「テスト」のままだと 7 日で連携が切れるため、「本番環境」に公開する
4. 「認証情報」→「認証情報を作成」→「OAuth クライアント ID」で、種類に「ウェブ アプリケーション」を選ぶ
5. 「承認済みのリダイレクト URI」に次を追加して作成する
   ${oauthRedirectUri(config)}${subdomainNote}
6. 表示されたクライアント ID とクライアントシークレットを控える`;
}

/**
 * Google OAuth クライアントの作成手順を示し、ID とシークレットを集める。
 * 値は `ctx.answers.GOOGLE_CLIENT_ID` / `ctx.answers.GOOGLE_CLIENT_SECRET` に入れ、
 * デプロイのステップが Workers Secret に登録する。設定ファイルには書かない。
 */
export const googleOAuthStep: SetupStep = {
  id: "google-oauth",
  async run(ctx) {
    ctx.prompter.info(
      ctx.interactive
        ? guide(ctx.config)
        : `Google OAuth クライアントのリダイレクト URI: ${oauthRedirectUri(ctx.config)}`,
    );
    await resolveSecret(ctx, {
      id: "GOOGLE_CLIENT_ID",
      message: "Google OAuth クライアント ID",
      visible: true,
    });
    await resolveSecret(ctx, {
      id: "GOOGLE_CLIENT_SECRET",
      message: "Google OAuth クライアントシークレット",
    });
  },
};
