import { resolveAccountId } from "../cloudflare/account.ts";
import { verifyApiToken } from "../cloudflare/verify-token.ts";
import { CancelledError, CliError } from "../errors.ts";
import {
  findGitHubRemotes,
  isGhReady,
  manualCommands,
  setActionsSecret,
  type GitHubRemote,
} from "../github/gh.ts";
import { askConfirm } from "../prompts/ask.ts";
import { getAccounts } from "../wrangler/commands.ts";
import type { SetupContext, SetupStep } from "./step.ts";

const API_TOKENS_URL = "https://dash.cloudflare.com/profile/api-tokens";

/** API トークンの作成先と、必要な権限の案内。 */
function tokenGuide(customDomain: string | undefined): string {
  return [
    "自動デプロイ用の Cloudflare API トークンを作成してください。",
    API_TOKENS_URL,
    "「Create Token」→「Create Custom Token」で次の権限を付け、対象はデプロイ先のアカウントだけにします。",
    "  Account / Workers Scripts / Edit",
    "  Account / D1 / Edit",
    "  Account / Account Settings / Read",
    ...(customDomain === undefined
      ? []
      : [
          `カスタムドメイン（${customDomain}）のゾーンには、次の権限も必要です。`,
          "  Zone / Workers Routes / Edit",
          "  Zone / DNS / Edit",
        ]),
  ].join("\n");
}

function manualGuide(reason: string, repository?: string): string {
  return [
    reason,
    "自動デプロイを使う場合は、次のコマンドか、GitHub のリポジトリの「Settings」→「Secrets and variables」→「Actions」で登録できます（値はコマンドの実行後の入力欄に貼り付けます）。",
    manualCommands(repository),
    `API トークンの作成: ${API_TOKENS_URL}`,
  ].join("\n");
}

async function chooseRepository(
  { prompter }: SetupContext,
  remotes: readonly [GitHubRemote, ...GitHubRemote[]],
): Promise<string> {
  const [first, ...others] = remotes;
  if (others.length === 0) {
    return first.repository;
  }
  return prompter.select({
    message: "secrets を登録する GitHub リポジトリ",
    options: remotes.map(({ name, repository }) => ({
      value: repository,
      label: `${repository}（${name}）`,
    })),
    initialValue: first.repository,
  });
}

/** 有効なトークンが入力されるまで尋ねる。空の入力なら `undefined` を返す。 */
async function askToken(
  { host, prompter }: SetupContext,
  accountId: string,
): Promise<string | undefined> {
  for (;;) {
    const input = await prompter.password({
      message: "Cloudflare API トークン（登録をやめる場合は空のまま Enter）",
      validate: (value) =>
        /^[\x21-\x7e]*$/.test(value.trim())
          ? undefined
          : "空白や全角文字を含めることはできません",
    });
    const token = input.trim();
    if (token === "") {
      return undefined;
    }
    const reason = await verifyApiToken(host, accountId, token);
    if (reason === undefined) {
      return token;
    }
    prompter.info(`${reason}\nトークンは登録していません。`);
  }
}

/** トークンを受け取って 2 つの secrets を登録する。利用者がやめたら false を返す。 */
async function register(
  ctx: SetupContext,
  repository: string,
): Promise<boolean> {
  const { config, cwd, host, prompter, saveConfig, wrangler } = ctx;
  const accountId = await resolveAccountId(
    wrangler,
    await getAccounts(wrangler),
  );
  if (accountId === undefined) {
    throw new CliError(
      "デプロイ先の Cloudflare アカウント ID が分かりません。",
    );
  }
  prompter.info(tokenGuide(config.customDomain));
  const token = await askToken(ctx, accountId);
  if (token === undefined) {
    return false;
  }
  const target = { cwd, repository };
  // 片方だけ登録して失敗したとき、次の実行で登録済みと扱わない
  delete config.githubActionsSecrets;
  await saveConfig();
  await setActionsSecret(host, target, "CLOUDFLARE_ACCOUNT_ID", accountId);
  await setActionsSecret(host, target, "CLOUDFLARE_API_TOKEN", token);
  config.githubActionsSecrets = true;
  await saveConfig();
  return true;
}

/**
 * 自動デプロイ用の secrets を GitHub Actions に登録する（任意）。
 * デプロイは済んでいるため、登録できなくても手順を案内してセットアップを続ける。
 */
export const githubActionsStep: SetupStep = {
  id: "github-actions",
  async run(ctx) {
    const { answers, config, cwd, host, interactive, prompter } = ctx;
    const requested = answers.githubActionsSecrets !== undefined;
    if (!interactive) {
      if (answers.githubActionsSecrets === "true") {
        prompter.info(
          "--yes では GitHub Actions の secrets を登録しません。対話モードで実行してください。",
        );
      }
      return;
    }
    const confirm = (target: string) =>
      askConfirm(ctx, {
        id: "githubActionsSecrets",
        message: `GitHub Actions に自動デプロイ用の secrets を登録しますか？（${target}）`,
        initialValue: false,
      });
    // フラグで答えが決まっていれば質問されない
    if (requested ? !(await confirm("")) : config.githubActionsSecrets) {
      return;
    }

    const [first, ...others] = await findGitHubRemotes(host, cwd);
    if (!(await isGhReady(host, cwd))) {
      prompter.info(
        manualGuide(
          "GitHub CLI（gh 2.57 以降）が無いか、ログインしていないため、GitHub Actions の secrets は登録していません。gh をインストールし、gh auth login でログインしてください。",
          first?.repository,
        ),
      );
      return;
    }
    if (first === undefined) {
      prompter.info(
        manualGuide(
          "カレントディレクトリの git リポジトリに GitHub の remote が無いため、GitHub Actions の secrets は登録していません。",
        ),
      );
      return;
    }
    const names = [first, ...others].map(({ repository }) => repository);
    if (!requested && !(await confirm(names.join("、")))) {
      return;
    }

    const repository = await chooseRepository(ctx, [first, ...others]);
    try {
      if (!(await register(ctx, repository))) {
        prompter.info("GitHub Actions の secrets は登録していません。");
        return;
      }
    } catch (error) {
      if (!(error instanceof CliError) || error instanceof CancelledError) {
        throw error;
      }
      prompter.info(manualGuide(error.message, repository));
      return;
    }
    prompter.info(
      `${repository} の GitHub Actions に CLOUDFLARE_ACCOUNT_ID と CLOUDFLARE_API_TOKEN を登録しました。登録し直すには --github-actions-secrets true を付けて実行してください。`,
    );
  },
};
