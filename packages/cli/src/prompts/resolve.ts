import type { z } from "zod";
import { validate } from "../config/schema.ts";
import { CliError } from "../errors.ts";
import { ANSWER_OPTIONS, type AnswerId } from "../options.ts";
import type { SetupContext } from "../steps/step.ts";

export interface Question<T> {
  id: AnswerId;
  /** 文字列の回答を検証し、設定に入れる値へ変換する。 */
  schema: z.ZodType<T>;
  /** 対話モードの初期値。非対話モードでは回答が無いときの値。 */
  initialValue?: string;
  /** 対話モードでの質問。 */
  ask: (validate: (value: string) => string | undefined) => Promise<string>;
}

/**
 * 1 つの質問の答えを決める。
 * フラグ・環境変数の回答があれば質問せずに使い、無ければ対話モードでは質問し、
 * 非対話モードでは `initialValue` を使う（それも無ければエラー）。
 */
export async function resolveAnswer<T>(
  ctx: Pick<SetupContext, "interactive" | "answers">,
  question: Question<T>,
): Promise<T> {
  const { flag, env } = ANSWER_OPTIONS[question.id];
  let raw = ctx.answers[question.id];
  if (raw === undefined && ctx.interactive) {
    raw = await question.ask((value) => {
      const checked = validate(question.schema, value);
      return checked.ok ? undefined : checked.message;
    });
  }
  raw ??= question.initialValue;
  if (raw === undefined) {
    throw new CliError(
      flag === undefined
        ? `環境変数 ${env} を指定してください。`
        : `--${flag} または環境変数 ${env} を指定してください。`,
    );
  }
  const result = validate(question.schema, raw);
  if (!result.ok) {
    const name = flag === undefined ? env : `--${flag}（${env}）`;
    throw new CliError(`${name}が不正です: ${result.message}`);
  }
  return result.value;
}
