import { randomBytes } from "node:crypto";
import type { SecretName } from "@sheetdb/shared";
import { CliError } from "../errors.ts";
import type { SetupContext } from "../steps/step.ts";

/** CLI が自動生成する Secret と、その生成方法（設計 §8.1.3）。 */
const GENERATORS = {
  APPLICATION_ID: () => randomBytes(16).toString("hex"),
  MASTER_KEY: () => randomBytes(32).toString("hex"),
  CONFIG_ENCRYPTION_KEY: () => randomBytes(32).toString("base64"),
} as const satisfies Partial<Record<SecretName, () => string>>;

/**
 * マスターキーを安全に用意できることを確認する。外部にリソースを作る前に呼ぶ。
 * 非対話モードの出力は CI のログに残るため、生成して表示することはせず、環境変数で受け取る。
 */
export function assertMasterKeyAvailable({
  answers,
  config,
  interactive,
}: Pick<SetupContext, "answers" | "config" | "interactive">): void {
  const masterKey = answers.MASTER_KEY;
  if (masterKey !== undefined && !/^\S+$/.test(masterKey)) {
    throw new CliError(
      "環境変数 SHEETDB_MASTER_KEY には、空白を含まない値を指定してください。",
    );
  }
  if (
    !interactive &&
    masterKey === undefined &&
    !config.secrets.includes("MASTER_KEY")
  ) {
    throw new CliError(
      "--yes ではマスターキーを表示できないため、生成しません。openssl rand -hex 32 などで作った値を安全な場所に保管し、環境変数 SHEETDB_MASTER_KEY で指定してください。",
    );
  }
}

/**
 * 未登録の Application ID・マスターキー・設定の暗号鍵を生成し、`ctx.answers` に入れる。
 * 登録済み、または既に値があるものは変えない。
 * 先に `assertMasterKeyAvailable` を呼ぶこと。非対話モードではマスターキーを生成しない。
 * 利用者が控える必要のある Application ID とマスターキーは、生成したときだけ表示する。
 */
export function ensureGeneratedSecrets(
  ctx: Pick<SetupContext, "config" | "answers" | "prompter">,
): void {
  const generated = (
    Object.keys(GENERATORS) as (keyof typeof GENERATORS)[]
  ).filter(
    (name) =>
      ctx.answers[name] === undefined && !ctx.config.secrets.includes(name),
  );
  for (const name of generated) {
    ctx.answers[name] = GENERATORS[name]();
  }

  const lines: string[] = [];
  if (generated.includes("APPLICATION_ID")) {
    lines.push(`Application ID: ${ctx.answers.APPLICATION_ID}`);
  }
  if (generated.includes("MASTER_KEY")) {
    lines.push(`マスターキー: ${ctx.answers.MASTER_KEY}`);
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
