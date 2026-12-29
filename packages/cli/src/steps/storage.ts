import { CONFIG_DEFAULTS } from "@sheetdb/shared";
import { storageProviderSchema } from "../config/schema.ts";
import { resolveAnswer } from "../prompts/resolve.ts";
import type { SetupStep } from "./step.ts";

/** ファイルの保存先を選ぶ。接続先の詳細は T9-4 で追加する。 */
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
  },
};
