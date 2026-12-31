import { parseArgs } from "node:util";
import packageJson from "../package.json" with { type: "json" };
import { init } from "./commands/init.ts";
import { DEFAULT_CONFIG_FILE } from "./config/io.ts";
import { CliError } from "./errors.ts";
import type { Host } from "./host.ts";
import {
  ANSWER_IDS,
  ANSWER_OPTIONS,
  answerFlags,
  collectAnswers,
} from "./options.ts";
import { createSilentPrompter, type Prompter } from "./prompts/prompter.ts";
import type { Wrangler } from "./wrangler/runner.ts";

/** プロセスとの境界。テストでは差し替える。 */
export interface CliEnvironment {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** 端末から入力できるか。 */
  isTTY: boolean;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  createPrompter: () => Prompter;
  createWrangler: () => Wrangler;
  host: Host;
}

export function helpText(): string {
  const answers = ANSWER_IDS.map((id) => {
    const { flag, env, description } = ANSWER_OPTIONS[id];
    return flag === undefined
      ? `  環境変数 ${env}\n      ${description}\n      秘匿情報のためフラグでは指定できません`
      : `  --${flag} <値>\n      ${description}\n      環境変数: ${env}`;
  });
  return `使い方: sheetdb <コマンド> [オプション]

コマンド:
  init    セットアップウィザードを実行して Cloudflare にデプロイし、${DEFAULT_CONFIG_FILE} を保存する

共通オプション:
  -h, --help       このヘルプを表示する
  -v, --version    バージョンを表示する

init のオプション:
  -y, --yes
      質問せずに実行する（CI 向け）。未指定の項目は現在の値か既定値になる。
      ブラウザでの Google 連携は行わない。
      カスタムドメインに既存の DNS レコードや他の Worker の割り当てがあれば置き換える
  --config <パス>
      設定ファイルのパス（既定: ${DEFAULT_CONFIG_FILE}）
  --force
      既存の設定ファイルを確認せずに更新する
${answers.join("\n")}

秘匿情報はフラグでも設定ファイルでも受け付けません。`;
}

function parse(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        ...answerFlags(),
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
        yes: { type: "boolean", short: "y" },
        force: { type: "boolean" },
        config: { type: "string" },
      },
    });
  } catch (error) {
    // parseArgs のメッセージに含まれるのはオプション名だけで、値は含まれない
    const reason = error instanceof Error ? error.message : "";
    throw new CliError(
      `オプションが不正です: ${reason}\nsheetdb --help で使い方を確認できます。`,
    );
  }
}

async function dispatch(
  argv: string[],
  environment: CliEnvironment,
): Promise<void> {
  const { values, positionals } = parse(argv);
  if (values.version) {
    environment.stdout(packageJson.version);
    return;
  }
  const [command, ...rest] = positionals;
  if (values.help || command === undefined) {
    environment.stdout(helpText());
    return;
  }
  if (command !== "init" || rest.length > 0) {
    throw new CliError(
      "コマンドが不正です。sheetdb --help で使い方を確認できます。",
    );
  }

  const interactive = !values.yes;
  if (interactive && !environment.isTTY) {
    throw new CliError(
      "対話できる端末ではありません。--yes を付けて、回答をフラグか環境変数で指定してください。",
    );
  }
  await init({
    cwd: environment.cwd,
    configPath: values.config,
    interactive,
    force: values.force ?? false,
    answers: collectAnswers(values, environment.env),
    prompter: interactive
      ? environment.createPrompter()
      : createSilentPrompter(environment.stdout),
    wrangler: environment.createWrangler(),
    host: environment.host,
  });
}

/** CLI を実行し、終了コードを返す。 */
export async function run(
  argv: string[],
  environment: CliEnvironment,
): Promise<number> {
  try {
    await dispatch(argv, environment);
    return 0;
  } catch (error) {
    if (error instanceof CliError) {
      environment.stderr(error.message);
      return error.exitCode;
    }
    // 想定外の例外のメッセージには秘匿情報が混ざりうるため、種類だけを表示する
    const name = error instanceof Error ? error.name : typeof error;
    environment.stderr(`予期しないエラーが発生しました（${name}）。`);
    return 1;
  }
}
