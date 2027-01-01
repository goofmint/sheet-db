import {
  CACHE_TTL_SECONDS_RANGE,
  SECRET_NAMES,
  STORAGE_PROVIDERS,
  type ConfigKey,
} from "@sheetdb/shared";
import { z } from "zod";

export const projectNameSchema = z
  .string()
  .trim()
  .min(1, "プロジェクト名を入力してください")
  .max(100, "プロジェクト名は 100 文字以内にしてください");

/** Worker 名は `<name>.workers.dev` のラベルになるため、DNS ラベルの規則に従う。 */
export const workerNameSchema = z
  .string()
  .trim()
  .regex(
    /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/,
    "Worker 名は英小文字・数字・ハイフンの 1〜63 文字にしてください（先頭と末尾にハイフンは使えません）",
  );

/** スキームやパスを含まないホスト名。 */
const hostnameSchema = (label: string, example: string) =>
  z
    .string()
    .trim()
    .toLowerCase()
    .max(253, `${label}は 253 文字以内にしてください`)
    .regex(
      /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/,
      `${label}は ${example} のようなホスト名で入力してください`,
    );

export const customDomainSchema = hostnameSchema(
  "カスタムドメイン",
  "api.example.com",
);

export const auth0DomainSchema = hostnameSchema(
  "Auth0 のドメイン",
  "tenant.us.auth0.com",
);

/** D1 データベースの ID（UUID）。 */
export const databaseIdSchema = z.guid("D1 の ID は UUID で指定してください");

export const storageProviderSchema = z.enum(STORAGE_PROVIDERS);

const { min: TTL_MIN, max: TTL_MAX } = CACHE_TTL_SECONDS_RANGE;
export const CACHE_TTL_MESSAGE = `キャッシュ TTL は ${TTL_MIN}〜${TTL_MAX} の整数にしてください`;

export const cacheTtlSecondsSchema = z
  .int(CACHE_TTL_MESSAGE)
  .min(TTL_MIN, CACHE_TTL_MESSAGE)
  .max(TTL_MAX, CACHE_TTL_MESSAGE);

/** NUL は SQLite の文字列リテラルで表せず、D1 に書き込めないため拒否する。 */
export const textSchema = z
  .string()
  .trim()
  .min(1, "空文字は指定できません")
  .refine((value) => !value.includes("\0"), "NUL 文字は指定できません");

/** 認証情報やトークンが紛れ込まないよう、認証情報・クエリ・フラグメント付きの URL は拒否する。 */
export const urlSchema = textSchema.refine((value) => {
  const url = URL.parse(value);
  return (
    url !== null &&
    (url.protocol === "https:" || url.protocol === "http:") &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash
  );
}, "認証情報・クエリ・フラグメントを含まない http(s) の URL を指定してください");

/** サーバーは表示名の無いアドレスだけを受け付ける（設計 §6.3）。 */
export const emailFromSchema = z
  .string()
  .trim()
  .max(254, "メールアドレスは 254 文字以内にしてください")
  .pipe(
    z.email("noreply@example.com のようなメールアドレスを入力してください"),
  );

/** メールの送信元の表示名になるため、ヘッダーを壊す制御文字は拒否する。 */
export const appNameSchema = textSchema.regex(
  /^\P{Cc}*$/u,
  "アプリ名に改行などの制御文字は使えません",
);

/** S3 のバケット名。URL のパスに使うため、名前に使えない文字は拒否する。 */
export const s3BucketSchema = textSchema.regex(
  /^[A-Za-z0-9][A-Za-z0-9._-]{1,61}[A-Za-z0-9]$/,
  "バケット名は英数字・ドット・ハイフン・アンダースコアの 3〜63 文字にしてください",
);

/** Google Picker の `setDeveloperKey` に渡す、ブラウザに公開される API キー。 */
export const googleApiKeySchema = textSchema.regex(
  /^\S*$/,
  "API キーに空白を含めることはできません",
);

/** Google Picker の `setAppId` に渡す値。プロジェクト ID ではなく番号。 */
export const googleProjectNumberSchema = z
  .string()
  .trim()
  .regex(
    /^\d+$/,
    "プロジェクト番号は数字だけで入力してください（プロジェクト ID ではありません）",
  );

/**
 * D1 `configs` に入れる値のうち、CLI が扱う秘匿でないもの（キー名は設計 §8.3 と同じ）。
 * 省略したキーにはサーバー側の既定値が使われる。
 */
export const settingsSchema = z.strictObject({
  storage_provider: storageProviderSchema.optional(),
  s3_endpoint: urlSchema.optional(),
  s3_bucket: s3BucketSchema.optional(),
  s3_region: textSchema.optional(),
  s3_public_base_url: urlSchema.optional(),
  cache_ttl_seconds: cacheTtlSecondsSchema.optional(),
  allow_create_sheet_via_api: z.boolean().optional(),
  allow_add_column_via_api: z.boolean().optional(),
  auth0_domain: auth0DomainSchema.optional(),
  auth0_client_id: textSchema.optional(),
  email_from: emailFromSchema.optional(),
  app_name: appNameSchema.optional(),
  public_url: urlSchema.optional(),
  verify_user_emails: z.boolean().optional(),
  google_api_key: googleApiKeySchema.optional(),
  google_project_number: googleProjectNumberSchema.optional(),
} satisfies Partial<Record<ConfigKey, z.ZodType>>);

/** デプロイ先のオリジン。パスは含めない。 */
const endpointSchema = z.string().refine((value) => {
  const url = URL.parse(value);
  return url?.protocol === "https:" && url.origin === value;
}, "https:// とホスト名だけの URL を指定してください");

/** `sheetdb.config.json` の内容（設計 §8.1.1）。秘匿情報の値は持たない。 */
export const configSchema = z.strictObject({
  version: z.literal(1),
  projectName: projectNameSchema,
  workerName: workerNameSchema,
  customDomain: customDomainSchema.optional(),
  d1DatabaseId: databaseIdSchema.optional(),
  endpoint: endpointSchema.optional(),
  /** 自動デプロイ用の secrets を GitHub Actions に登録済みか。値は決して入れない。 */
  githubActionsSecrets: z.boolean().optional(),
  settings: settingsSchema,
  /** 登録済みの Workers Secret の名前。値は決して入れない。 */
  secrets: z
    .array(z.enum(SECRET_NAMES))
    .refine(
      (names) => new Set(names).size === names.length,
      "Secret 名が重複しています",
    ),
});

export type SheetDbConfig = z.output<typeof configSchema>;

/** ウィザードの途中の設定。必須項目は対応するステップが埋める。 */
export type ConfigDraft = Partial<
  Pick<
    SheetDbConfig,
    | "projectName"
    | "workerName"
    | "customDomain"
    | "d1DatabaseId"
    | "endpoint"
    | "githubActionsSecrets"
  >
> &
  Pick<SheetDbConfig, "version" | "settings" | "secrets">;

export function createDraft(existing?: SheetDbConfig): ConfigDraft {
  return existing
    ? structuredClone(existing)
    : { version: 1, settings: {}, secrets: [] };
}

const { localeError } = z.locales.ja();

/**
 * 値を検証し、失敗したら `{ message }` を返す。
 * メッセージには項目名と理由だけを入れ、入力値は含めない。
 */
export function validate<T>(
  schema: z.ZodType<T>,
  value: unknown,
): { ok: true; value: T } | { ok: false; message: string } {
  const result = schema.safeParse(value, { error: localeError });
  if (result.success) {
    return { ok: true, value: result.data };
  }
  const message = result.error.issues
    .map((issue) =>
      issue.path.length > 0
        ? `${issue.path.join(".")}: ${issue.message}`
        : issue.message,
    )
    .join("\n");
  return { ok: false, message };
}
