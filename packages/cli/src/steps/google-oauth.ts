import type { z } from "zod";
import {
  googleApiKeySchema,
  googleProjectNumberSchema,
  type ConfigDraft,
} from "../config/schema.ts";
import type { AnswerId } from "../options.ts";
import { resolveAnswer } from "../prompts/resolve.ts";
import { resolveSecret } from "../prompts/secret.ts";
import type { SetupContext, SetupStep } from "./step.ts";

type HostConfig = Pick<ConfigDraft, "customDomain" | "workerName">;

/** Worker の URL。workers.dev のサブドメインはまだ分からない。 */
function workerOrigin({ customDomain, workerName }: HostConfig): string {
  const host =
    customDomain ??
    `${workerName ?? "<Worker 名>"}.<アカウントのサブドメイン>.workers.dev`;
  return `https://${host}`;
}

/** Google に登録するリダイレクト URI。 */
export function oauthRedirectUri(config: HostConfig): string {
  return `${workerOrigin(config)}/setup/oauth/callback`;
}

function guide(config: ConfigDraft): string {
  const subdomainNote =
    config.customDomain === undefined
      ? "\n   <アカウントのサブドメイン> は、Cloudflare ダッシュボードの「Workers & Pages」で確認した値に置き換える（手順 7 も同じ）"
      : "";
  return `Google Cloud コンソール（https://console.cloud.google.com/）で OAuth クライアントを作成してください。
1. プロジェクトを作成するか、既存のプロジェクトを選ぶ
2. 「API とサービス」→「ライブラリ」で Google Sheets API、Google Drive API、Google Picker API を有効にする
3. OAuth 同意画面を設定し、スコープ https://www.googleapis.com/auth/drive.file を追加する
   公開ステータスが「テスト」のままだと 7 日で連携が切れるため、「本番環境」に公開する
4. 「認証情報」→「認証情報を作成」→「OAuth クライアント ID」で、種類に「ウェブ アプリケーション」を選ぶ
5. 「承認済みのリダイレクト URI」に次を追加して作成する
   ${oauthRedirectUri(config)}${subdomainNote}
6. 表示されたクライアント ID とクライアントシークレットを控える
7. 「認証情報」→「認証情報を作成」→「API キー」で、Google Picker 用のブラウザ API キーを作成する
   「API の制限」は Google Picker API だけにし、「アプリケーションの制限」は HTTP リファラーにして次の 2 つを含める
   ${workerOrigin(config)}/*
   https://docs.google.com/*
8. プロジェクトの「ダッシュボード」で、プロジェクト番号（数字だけの値。プロジェクト ID とは別）を控える`;
}

function askSetting(
  ctx: SetupContext,
  question: {
    id: AnswerId;
    message: string;
    schema: z.ZodType<string>;
    current: string | undefined;
  },
): Promise<string> {
  const { id, message, schema, current } = question;
  const initial = current === undefined ? {} : { initialValue: current };
  return resolveAnswer(ctx, {
    id,
    schema,
    ...initial,
    ask: (validate) => ctx.prompter.text({ message, ...initial, validate }),
  });
}

/**
 * Google OAuth クライアントの作成手順を示し、ID とシークレットを集める。
 * 値は `ctx.answers.GOOGLE_CLIENT_ID` / `ctx.answers.GOOGLE_CLIENT_SECRET` に入れ、
 * デプロイのステップが Workers Secret に登録する。設定ファイルには書かない。
 * Google Picker に渡す API キーとプロジェクト番号はブラウザに公開される値なので、
 * `config.settings` に入れる。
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

    const { settings } = ctx.config;
    settings.google_api_key = await askSetting(ctx, {
      id: "googleApiKey",
      message: "Google Picker 用のブラウザ API キー",
      schema: googleApiKeySchema,
      current: settings.google_api_key,
    });
    settings.google_project_number = await askSetting(ctx, {
      id: "googleProjectNumber",
      message: "Google Cloud のプロジェクト番号",
      schema: googleProjectNumberSchema,
      current: settings.google_project_number,
    });
  },
};
