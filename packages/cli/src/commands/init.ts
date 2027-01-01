import { resolve } from "node:path";
import { DEFAULT_CONFIG_FILE, readConfig, writeConfig } from "../config/io.ts";
import { createDraft } from "../config/schema.ts";
import { CancelledError, CliError } from "../errors.ts";
import type { Host } from "../host.ts";
import type { Answers } from "../options.ts";
import type { Prompter } from "../prompts/prompter.ts";
import { runSteps, SETUP_STEPS, type SetupStep } from "../steps/index.ts";
import type { Wrangler } from "../wrangler/runner.ts";

export interface InitOptions {
  cwd: string;
  /** 設定ファイルのパス。相対パスは `cwd` を基準にする。 */
  configPath?: string | undefined;
  interactive: boolean;
  /** 既存の設定ファイルを確認せずに更新する。 */
  force: boolean;
  answers: Answers;
  prompter: Prompter;
  wrangler: Wrangler;
  host: Host;
  steps?: readonly SetupStep[];
}

/** セットアップウィザードを実行し、結果を設定ファイルに保存する。 */
export async function init(options: InitOptions): Promise<void> {
  const { interactive, force, answers, prompter } = options;
  const path = resolve(options.cwd, options.configPath ?? DEFAULT_CONFIG_FILE);

  prompter.intro("SheetDB セットアップ");

  const existing = await readConfig(path);
  if (existing && !force) {
    if (!interactive) {
      throw new CliError(
        `設定ファイルが既に存在します: ${path}\n更新する場合は --force を付けてください。`,
      );
    }
    const update = await prompter.confirm({
      message: `${path} が既に存在します。現在の値を初期値にして更新しますか？`,
      initialValue: false,
    });
    if (!update) {
      throw new CancelledError(
        "中断しました。設定ファイルは変更していません。",
      );
    }
  }

  const config = createDraft(existing);
  let overwrite = existing !== undefined;
  const saveConfig = async () => {
    await writeConfig(path, config, { overwrite });
    overwrite = true;
  };

  await runSteps(options.steps ?? SETUP_STEPS, {
    interactive,
    cwd: options.cwd,
    prompter,
    // ステップが Secret の値を書き込むため、呼び出し元のオブジェクトとは分ける
    answers: { ...answers },
    config,
    wrangler: options.wrangler,
    host: options.host,
    saveConfig,
  });
  await saveConfig();

  prompter.outro(`設定を ${path} に保存しました。`);
}
