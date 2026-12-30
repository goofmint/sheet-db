import type { SecretName } from "@sheetdb/shared";
import { z } from "zod";
import type { AnswerId } from "../options.ts";
import type { SetupContext } from "../steps/step.ts";
import { resolveAnswer } from "./resolve.ts";

const secretSchema = z
  .string()
  .trim()
  .min(1, "値を入力してください")
  .regex(/^\S*$/, "空白を含めることはできません");

/** 空文字は「登録済みの値を変更しない」を表す。 */
const keepableSecretSchema = z
  .string()
  .trim()
  .transform((value) => value || undefined)
  .pipe(secretSchema.optional());

export interface SecretQuestion {
  /** Workers Secret の名前。 */
  id: AnswerId & SecretName;
  message: string;
  /** 入力内容を画面に表示してよい値（クライアント ID など）。 */
  visible?: boolean;
}

/**
 * Workers Secret にする値を集め、`ctx.answers[<Secret 名>]` に入れる。
 * 値を設定ファイルには書かない。登録と `config.secrets` への名前の追加は、
 * デプロイのステップが行う。登録済み（`config.secrets` にある）の Secret は
 * 省略でき、その場合 `ctx.answers` には何も入らない。
 */
export async function resolveSecret(
  ctx: Pick<SetupContext, "interactive" | "answers" | "config" | "prompter">,
  { id, message, visible = false }: SecretQuestion,
): Promise<void> {
  const registered = ctx.config.secrets.includes(id);
  const value = await resolveAnswer<string | undefined>(ctx, {
    id,
    schema: registered ? keepableSecretSchema : secretSchema,
    ...(registered ? { initialValue: "" } : {}),
    ask: (validate) => {
      const prompt = {
        message: registered
          ? `${message}（登録済み。変更しない場合は空のまま Enter）`
          : message,
        validate,
      };
      return visible
        ? ctx.prompter.text(prompt)
        : ctx.prompter.password(prompt);
    },
  });
  if (value === undefined) {
    delete ctx.answers[id];
  } else {
    ctx.answers[id] = value;
  }
}
