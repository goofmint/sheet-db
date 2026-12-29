import { CONFIG_DEFAULTS } from "@sheetdb/shared";
import { z } from "zod";
import { CACHE_TTL_MESSAGE, cacheTtlSecondsSchema } from "../config/schema.ts";
import { resolveAnswer } from "../prompts/resolve.ts";
import type { SetupStep } from "./step.ts";

const ttlAnswerSchema = z
  .string()
  .trim()
  .regex(/^\d+$/, CACHE_TTL_MESSAGE)
  .transform(Number)
  .pipe(cacheTtlSecondsSchema);

const booleanAnswerSchema = z
  .enum(["true", "false"])
  .transform((value) => value === "true");

/** 任意設定を決める。Auth0 やメールなど残りの項目は T9-5 で追加する。 */
export const settingsStep: SetupStep = {
  id: "settings",
  async run(ctx) {
    const { prompter } = ctx;
    const { settings } = ctx.config;

    const ttl = String(
      settings.cache_ttl_seconds ?? CONFIG_DEFAULTS.cache_ttl_seconds,
    );
    settings.cache_ttl_seconds = await resolveAnswer(ctx, {
      id: "cacheTtlSeconds",
      schema: ttlAnswerSchema,
      initialValue: ttl,
      ask: (validate) =>
        prompter.text({
          message: "キャッシュ TTL（秒）",
          initialValue: ttl,
          validate,
        }),
    });

    const allowCreateSheet =
      settings.allow_create_sheet_via_api ??
      CONFIG_DEFAULTS.allow_create_sheet_via_api;
    settings.allow_create_sheet_via_api = await resolveAnswer(ctx, {
      id: "allowCreateSheet",
      schema: booleanAnswerSchema,
      initialValue: String(allowCreateSheet),
      ask: async () =>
        String(
          await prompter.confirm({
            message: "API からのシート作成を許可しますか？",
            initialValue: allowCreateSheet,
          }),
        ),
    });
  },
};
