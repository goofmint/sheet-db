import { randomBytes } from "node:crypto";
import type { SecretName } from "@sheetdb/shared";
import type { SetupContext } from "../steps/step.ts";

/** CLI が自動生成する Secret と、その生成方法（設計 §8.1.3）。 */
const GENERATORS = {
  APPLICATION_ID: () => randomBytes(16).toString("hex"),
  MASTER_KEY: () => randomBytes(32).toString("hex"),
  CONFIG_ENCRYPTION_KEY: () => randomBytes(32).toString("base64"),
} as const satisfies Partial<Record<SecretName, () => string>>;

/**
 * 未登録の Application ID・マスターキー・設定の暗号鍵を生成し、`ctx.secretValues` に入れる。
 * 登録済み、または既に値があるものは変えない。
 * 利用者が控える必要のある Application ID とマスターキーは、生成したときだけ表示する。
 */
export function ensureGeneratedSecrets(
  ctx: Pick<SetupContext, "config" | "secretValues" | "prompter">,
): void {
  const generated = (
    Object.keys(GENERATORS) as (keyof typeof GENERATORS)[]
  ).filter(
    (name) =>
      ctx.secretValues[name] === undefined &&
      !ctx.config.secrets.includes(name),
  );
  for (const name of generated) {
    ctx.secretValues[name] = GENERATORS[name]();
  }

  const lines: string[] = [];
  if (generated.includes("APPLICATION_ID")) {
    lines.push(`Application ID: ${ctx.secretValues.APPLICATION_ID}`);
  }
  if (generated.includes("MASTER_KEY")) {
    lines.push(`マスターキー: ${ctx.secretValues.MASTER_KEY}`);
  }
  if (lines.length > 0) {
    ctx.prompter.info(
      [
        "次の値を生成しました。後から再表示できないため、今すぐ安全な場所に控えてください。",
        ...lines,
      ].join("\n"),
    );
  }
}
