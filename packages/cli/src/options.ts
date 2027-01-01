import type { SecretName } from "@sheetdb/shared";
import type { ParseArgsOptionsConfig } from "node:util";

export interface AnswerOption {
  /** 秘匿情報は履歴やプロセス一覧に残るため、フラグを定義せず環境変数だけで受け付ける。 */
  flag?: string;
  env: string;
  description: string;
}

const DEFINITIONS = {
  projectName: {
    flag: "project-name",
    env: "SHEETDB_PROJECT_NAME",
    description: "プロジェクト名（--yes では必須）",
  },
  workerName: {
    flag: "worker-name",
    env: "SHEETDB_WORKER_NAME",
    description: "Worker 名（既定: プロジェクト名から生成）",
  },
  customDomain: {
    flag: "custom-domain",
    env: "SHEETDB_CUSTOM_DOMAIN",
    description: "カスタムドメイン（空文字で解除）",
  },
  storageProvider: {
    flag: "storage-provider",
    env: "SHEETDB_STORAGE_PROVIDER",
    description: "ファイルの保存先: s3 / google_drive（既定: s3）",
  },
  useR2: {
    flag: "use-r2",
    env: "SHEETDB_USE_R2",
    description:
      "S3 互換ストレージに Cloudflare R2 を使う: true / false（既定: エンドポイントから判定し、未指定なら true）",
  },
  s3Bucket: {
    flag: "s3-bucket",
    env: "SHEETDB_S3_BUCKET",
    description: "S3 のバケット名（s3 では必須）",
  },
  s3Endpoint: {
    flag: "s3-endpoint",
    env: "SHEETDB_S3_ENDPOINT",
    description: "S3 互換 API の URL。バケット名は含めない（s3 では必須）",
  },
  s3Region: {
    flag: "s3-region",
    env: "SHEETDB_S3_REGION",
    description: "S3 のリージョン（R2 の既定: auto。R2 以外では必須）",
  },
  s3PublicBaseUrl: {
    flag: "s3-public-base-url",
    env: "SHEETDB_S3_PUBLIC_BASE_URL",
    description:
      "ファイルの配信 URL のベース（R2 では必須。R2 以外は空文字で解除）",
  },
  S3_ACCESS_KEY_ID: {
    env: "SHEETDB_S3_ACCESS_KEY_ID",
    description: "S3 のアクセスキー ID（--yes の s3 では未登録なら必須）",
  },
  S3_SECRET_ACCESS_KEY: {
    env: "SHEETDB_S3_SECRET_ACCESS_KEY",
    description:
      "S3 のシークレットアクセスキー（--yes の s3 では未登録なら必須）",
  },
  auth0Domain: {
    flag: "auth0-domain",
    env: "SHEETDB_AUTH0_DOMAIN",
    description: "Auth0 のドメイン（空文字で Auth0 を使わない）",
  },
  auth0ClientId: {
    flag: "auth0-client-id",
    env: "SHEETDB_AUTH0_CLIENT_ID",
    description: "Auth0 の Client ID（Auth0 を使う場合は必須）",
  },
  cacheTtlSeconds: {
    flag: "cache-ttl-seconds",
    env: "SHEETDB_CACHE_TTL_SECONDS",
    description: "キャッシュ TTL の秒数（60〜86400、既定: 1800）",
  },
  allowCreateSheet: {
    flag: "allow-create-sheet",
    env: "SHEETDB_ALLOW_CREATE_SHEET",
    description: "API からのシート作成: true / false（既定: true）",
  },
  allowAddColumn: {
    flag: "allow-add-column",
    env: "SHEETDB_ALLOW_ADD_COLUMN",
    description: "API からのカラム追加: true / false（既定: true）",
  },
  emailFrom: {
    flag: "email-from",
    env: "SHEETDB_EMAIL_FROM",
    description: "メールの送信元アドレス（空文字で解除）",
  },
  appName: {
    flag: "app-name",
    env: "SHEETDB_APP_NAME",
    description: "メールに表示するアプリ名（空文字で解除）",
  },
  publicUrl: {
    flag: "public-url",
    env: "SHEETDB_PUBLIC_URL",
    description:
      "API の公開 URL。ベースパスまで含める（例: https://example.com/parse。空文字で解除）",
  },
  verifyUserEmails: {
    flag: "verify-user-emails",
    env: "SHEETDB_VERIFY_USER_EMAILS",
    description:
      "ログインにメール確認を必須にする: true / false（既定: false。true には送信元と公開 URL が必要）",
  },
  MASTER_KEY: {
    env: "SHEETDB_MASTER_KEY",
    description:
      "マスターキー（--yes では未登録なら必須。対話モードでは省略すると生成する）。登録済みなら、この値に置き換える",
  },
  GOOGLE_CLIENT_ID: {
    flag: "google-client-id",
    env: "SHEETDB_GOOGLE_CLIENT_ID",
    description: "Google OAuth のクライアント ID（--yes では未登録なら必須）",
  },
  GOOGLE_CLIENT_SECRET: {
    env: "SHEETDB_GOOGLE_CLIENT_SECRET",
    description:
      "Google OAuth のクライアントシークレット（--yes では未登録なら必須）",
  },
  googleApiKey: {
    flag: "google-api-key",
    env: "SHEETDB_GOOGLE_API_KEY",
    description: "Google Picker 用のブラウザ API キー（--yes では必須）",
  },
  googleProjectNumber: {
    flag: "google-project-number",
    env: "SHEETDB_GOOGLE_PROJECT_NUMBER",
    description: "Google Cloud のプロジェクト番号（--yes では必須）",
  },
  githubActionsSecrets: {
    flag: "github-actions-secrets",
    env: "SHEETDB_GITHUB_ACTIONS_SECRETS",
    description:
      "自動デプロイ用の secrets を GitHub Actions に登録する: true / false（true なら登録済みでも登録し直す。--yes では登録しない）",
  },
} as const satisfies Record<string, AnswerOption>;

export type AnswerId = keyof typeof DEFINITIONS;

/**
 * ウィザードの回答を、対話の代わりに渡すためのフラグと環境変数。
 * Workers Secret になる回答の ID は、Secret 名と同じにする。
 */
export const ANSWER_OPTIONS: Readonly<Record<AnswerId, AnswerOption>> =
  DEFINITIONS;

/**
 * フラグ・環境変数で渡された未検証の回答と、ステップが集めた Workers Secret の値。
 * Secret は Secret 名をキーにして入れる。設定ファイルには保存しない。
 */
export type Answers = Partial<Record<AnswerId | SecretName, string>>;

export const ANSWER_IDS = Object.keys(ANSWER_OPTIONS) as AnswerId[];

/** `util.parseArgs` に渡すフラグの定義。 */
export function answerFlags(): ParseArgsOptionsConfig {
  return Object.fromEntries(
    ANSWER_IDS.flatMap((id) => {
      const { flag } = ANSWER_OPTIONS[id];
      return flag === undefined ? [] : [[flag, { type: "string" }]];
    }),
  );
}

/** 回答を集める。フラグを環境変数より優先し、空の環境変数は未指定として扱う。 */
export function collectAnswers(
  flags: Readonly<Record<string, unknown>>,
  env: NodeJS.ProcessEnv,
): Answers {
  const answers: Answers = {};
  for (const id of ANSWER_IDS) {
    const option = ANSWER_OPTIONS[id];
    const flag = option.flag === undefined ? undefined : flags[option.flag];
    const value =
      typeof flag === "string" ? flag : env[option.env] || undefined;
    if (value !== undefined) {
      answers[id] = value;
    }
  }
  return answers;
}
