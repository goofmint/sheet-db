import { CONFIG_DEFAULTS } from "@sheetdb/shared";
import { z } from "zod";
import { CACHE_TTL_MESSAGE, cacheTtlSecondsSchema } from "../config/schema.ts";
import { askConfirm, askText } from "../prompts/ask.ts";
import type { SetupStep } from "./step.ts";

const ttlAnswerSchema = z
  .string()
  .trim()
  .regex(/^\d+$/, CACHE_TTL_MESSAGE)
  .transform(Number)
  .pipe(cacheTtlSecondsSchema);

/** 任意設定を決める。Auth0 やメールなど残りの項目は T9-5 で追加する。 */
export const settingsStep: SetupStep = {
  id: "settings",
  async run(ctx) {
    const { settings } = ctx.config;

    const ttl = String(
      settings.cache_ttl_seconds ?? CONFIG_DEFAULTS.cache_ttl_seconds,
    );
    settings.cache_ttl_seconds = await askText(ctx, {
      id: "cacheTtlSeconds",
      message: "キャッシュ TTL（秒）",
      schema: ttlAnswerSchema,
      initialValue: ttl,
    });
    settings.allow_create_sheet_via_api = await askConfirm(ctx, {
      id: "allowCreateSheet",
      message: "API からのシート作成を許可しますか？",
      initialValue:
        settings.allow_create_sheet_via_api ??
        CONFIG_DEFAULTS.allow_create_sheet_via_api,
    });
  },
};
