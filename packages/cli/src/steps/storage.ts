import { CONFIG_DEFAULTS } from "@sheetdb/shared";
import {
  s3BucketSchema,
  storageProviderSchema,
  textSchema,
  urlSchema,
} from "../config/schema.ts";
import { askConfirm, askText, emptyAsUnset } from "../prompts/ask.ts";
import { resolveAnswer } from "../prompts/resolve.ts";
import { resolveSecret } from "../prompts/secret.ts";
import type { SetupContext, SetupStep } from "./step.ts";

const R2_GUIDE = `Cloudflare R2 を使う準備をしてください。
1. バケットを作成する: wrangler r2 bucket create <バケット名>
2. Cloudflare ダッシュボードの R2 の画面で S3 API トークンを作成する
   権限は「オブジェクト読み取りと書き込み」にし、対象を作成したバケットに限定する
3. 表示されたアクセスキー ID とシークレットアクセスキーを控える（後から再表示できない）
4. バケットの設定で、カスタムドメインか r2.dev の公開 URL を有効にする
S3 API のエンドポイント: https://<アカウント ID>.r2.cloudflarestorage.com`;

function isR2Endpoint(endpoint: string): boolean {
  return (
    URL.parse(endpoint)?.hostname.endsWith(".r2.cloudflarestorage.com") ?? false
  );
}

/** ダッシュボードはバケット名付きの URL も表示するため、パスの混入を拒否する。 */
const r2EndpointSchema = urlSchema.refine(
  (value) => isR2Endpoint(value) && URL.parse(value)?.pathname === "/",
  "R2 のエンドポイントは https://<アカウント ID>.r2.cloudflarestorage.com の形式で、バケット名を含めずに指定してください",
);

/** R2 に固有の検証を、R2 を使わないという回答で避けられないようにする。 */
const otherEndpointSchema = urlSchema.refine(
  (value) => !isR2Endpoint(value),
  "R2 のエンドポイントです。R2 を使う設定（--use-r2 true）にしてください",
);

/** S3 API のエンドポイントは署名の無い読み取りを受け付けないため、配信には使えない。 */
const r2PublicBaseUrlSchema = urlSchema.refine(
  (value) => !isR2Endpoint(value),
  "S3 API のエンドポイントではなく、カスタムドメインか r2.dev の公開 URL を指定してください",
);

/** S3 互換ストレージの接続先と鍵を集める。 */
async function askS3(ctx: SetupContext): Promise<void> {
  const { settings } = ctx.config;

  const knownEndpoint = ctx.answers.s3Endpoint ?? settings.s3_endpoint;
  const useR2 = await askConfirm(ctx, {
    id: "useR2",
    message: "Cloudflare R2 を使いますか？",
    initialValue: knownEndpoint === undefined || isR2Endpoint(knownEndpoint),
  });
  if (useR2 && ctx.interactive) {
    ctx.prompter.info(R2_GUIDE);
  }

  settings.s3_bucket = await askText(ctx, {
    id: "s3Bucket",
    message: "バケット名",
    schema: s3BucketSchema,
    initialValue: settings.s3_bucket,
  });

  // R2 とそれ以外を切り替えたら、前の接続先を初期値にしない
  const current =
    settings.s3_endpoint === undefined ||
    isR2Endpoint(settings.s3_endpoint) === useR2
      ? settings
      : {};
  settings.s3_endpoint = await askText(ctx, {
    id: "s3Endpoint",
    message: "S3 API のエンドポイント（URL。バケット名は含めない）",
    schema: useR2 ? r2EndpointSchema : otherEndpointSchema,
    initialValue: current.s3_endpoint,
  });
  settings.s3_region = await askText(ctx, {
    id: "s3Region",
    message: useR2 ? "リージョン（R2 では auto）" : "リージョン",
    schema: textSchema,
    initialValue: current.s3_region ?? (useR2 ? "auto" : undefined),
  });

  const publicBaseUrl = await askText<string | undefined>(ctx, {
    id: "s3PublicBaseUrl",
    message: useR2
      ? "ファイルの配信 URL のベース（カスタムドメインか r2.dev の URL）"
      : "ファイルの配信 URL のベース（任意。空ならエンドポイントとバケット名から組み立てる）",
    schema: useR2 ? r2PublicBaseUrlSchema : emptyAsUnset(urlSchema),
    initialValue: current.s3_public_base_url ?? (useR2 ? undefined : ""),
  });
  if (publicBaseUrl === undefined) {
    delete settings.s3_public_base_url;
  } else {
    settings.s3_public_base_url = publicBaseUrl;
  }

  await resolveSecret(ctx, {
    id: "S3_ACCESS_KEY_ID",
    message: "アクセスキー ID",
  });
  await resolveSecret(ctx, {
    id: "S3_SECRET_ACCESS_KEY",
    message: "シークレットアクセスキー",
  });
}

/**
 * ファイルの保存先を選び、S3 互換なら接続先と鍵を集める。
 * 鍵は `ctx.answers.S3_ACCESS_KEY_ID` / `ctx.answers.S3_SECRET_ACCESS_KEY` に入れ、
 * デプロイのステップが Workers Secret に登録する。設定ファイルには書かない。
 */
export const storageStep: SetupStep = {
  id: "storage",
  async run(ctx) {
    const { settings } = ctx.config;
    const initialValue =
      settings.storage_provider ?? CONFIG_DEFAULTS.storage_provider;
    settings.storage_provider = await resolveAnswer(ctx, {
      id: "storageProvider",
      schema: storageProviderSchema,
      initialValue,
      ask: () =>
        ctx.prompter.select({
          message: "ファイルの保存先",
          options: [
            { value: "s3", label: "S3 互換ストレージ（Cloudflare R2 を含む）" },
            { value: "google_drive", label: "Google Drive" },
          ],
          initialValue,
        }),
    });

    if (settings.storage_provider === "s3") {
      await askS3(ctx);
      return;
    }
    // 環境変数に残っている S3 の鍵を、使わないのに登録しない
    delete ctx.answers.S3_ACCESS_KEY_ID;
    delete ctx.answers.S3_SECRET_ACCESS_KEY;
    ctx.prompter.info(
      "保存先のフォルダは、デプロイ後に開く Google の Web 画面で選択します。",
    );
  },
};
