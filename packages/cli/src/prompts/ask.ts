import { z } from "zod";
import type { AnswerId } from "../options.ts";
import type { SetupContext } from "../steps/step.ts";
import { resolveAnswer } from "./resolve.ts";

const booleanAnswerSchema = z
  .enum(["true", "false"])
  .transform((value) => value === "true");

/** 空文字を「未設定」とみなす回答のスキーマにする。 */
export function emptyAsUnset<T>(schema: z.ZodType<T, string>) {
  return z
    .string()
    .trim()
    .transform((value) => value || undefined)
    .pipe(schema.optional());
}

/** 1 行の文字列で答える質問。 */
export function askText<T>(
  ctx: SetupContext,
  question: {
    id: AnswerId;
    message: string;
    schema: z.ZodType<T>;
    initialValue?: string | undefined;
  },
): Promise<T> {
  const { id, message, schema, initialValue } = question;
  const initial = initialValue === undefined ? {} : { initialValue };
  return resolveAnswer(ctx, {
    id,
    schema,
    ...initial,
    ask: (validate) => ctx.prompter.text({ message, ...initial, validate }),
  });
}

/** はい / いいえで答える質問。フラグと環境変数では `true` / `false` で答える。 */
export function askConfirm(
  ctx: SetupContext,
  question: { id: AnswerId; message: string; initialValue: boolean },
): Promise<boolean> {
  const { id, message, initialValue } = question;
  return resolveAnswer(ctx, {
    id,
    schema: booleanAnswerSchema,
    initialValue: String(initialValue),
    ask: async () =>
      String(await ctx.prompter.confirm({ message, initialValue })),
  });
}
