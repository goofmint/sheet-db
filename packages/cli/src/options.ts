import type { SecretName } from "@sheetdb/shared";
import type { ParseArgsOptionsConfig } from "node:util";

/** ウィザードの回答を、対話の代わりに渡すためのフラグと環境変数。 */
export const ANSWER_OPTIONS = {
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
} as const satisfies Record<
  string,
  { flag: string; env: string; description: string }
>;

export type AnswerId = keyof typeof ANSWER_OPTIONS;

/**
 * フラグ・環境変数で渡された未検証の回答と、ステップが集めた Workers Secret の値。
 * Secret は Secret 名をキーにして入れる。設定ファイルには保存しない。
 */
export type Answers = Partial<Record<AnswerId | SecretName, string>>;

export const ANSWER_IDS = Object.keys(ANSWER_OPTIONS) as AnswerId[];

/** `util.parseArgs` に渡すフラグの定義。 */
export function answerFlags(): ParseArgsOptionsConfig {
  return Object.fromEntries(
    ANSWER_IDS.map((id) => [ANSWER_OPTIONS[id].flag, { type: "string" }]),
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
    const flag = flags[option.flag];
    const value =
      typeof flag === "string" ? flag : env[option.env] || undefined;
    if (value !== undefined) {
      answers[id] = value;
    }
  }
  return answers;
}
