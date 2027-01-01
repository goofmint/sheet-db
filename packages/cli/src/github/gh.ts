import { outputTail } from "../command-output.ts";
import { CliError } from "../errors.ts";
import type { Host } from "../host.ts";

const GITHUB_HOST = "github.com";

/** GitHub Actions に登録する secrets。自動デプロイのワークフローが使う。 */
export const ACTIONS_SECRETS = [
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_API_TOKEN",
] as const;
export type ActionsSecretName = (typeof ACTIONS_SECRETS)[number];

export interface GitHubRemote {
  /** git の remote 名。 */
  name: string;
  /** `owner/repo` の形。 */
  repository: string;
}

/**
 * `gh` がインストールされ、github.com にログイン済みかを返す。
 * 使っていないアカウントの失効で失敗しないよう `--active`（gh 2.57 以降）を付ける。
 */
export async function isGhReady(host: Host, cwd: string): Promise<boolean> {
  const result = await host.run(
    "gh",
    ["auth", "status", "--active", "--hostname", GITHUB_HOST],
    { cwd },
  );
  return result?.exitCode === 0;
}

const REPOSITORY_URL =
  /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/(?:[^@/]+@)?(?:ssh\.)?github\.com(?::\d+)?\/|(?:[^@/]+@)?github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i;

/** GitHub のリポジトリの URL から `owner/repo` を取り出す。GitHub でなければ `undefined`。 */
export function parseRepository(url: string): string | undefined {
  return REPOSITORY_URL.exec(url)?.[1];
}

/**
 * `cwd` の git リポジトリの remote のうち、GitHub のものを返す。
 * 自動デプロイは push で動くため、push 先の URL を見る。`origin` を先頭にし、同じリポジトリはまとめる。
 */
export async function findGitHubRemotes(
  host: Host,
  cwd: string,
): Promise<GitHubRemote[]> {
  const result = await host.run("git", ["remote", "-v"], { cwd });
  if (result?.exitCode !== 0) {
    return [];
  }
  const remotes = result.stdout.split("\n").flatMap((line) => {
    const [, name, url] = /^(\S+)\t(.+) \(push\)$/.exec(line.trim()) ?? [];
    const repository = url === undefined ? undefined : parseRepository(url);
    return name === undefined || repository === undefined
      ? []
      : [{ name, repository }];
  });
  remotes.sort(
    (a, b) => Number(b.name === "origin") - Number(a.name === "origin"),
  );
  return remotes.filter(
    ({ repository }, index) =>
      remotes.findIndex((other) => other.repository === repository) === index,
  );
}

/** GitHub Actions の secret を登録する。値は引数に載せず、標準入力で渡す。 */
export async function setActionsSecret(
  host: Host,
  target: { cwd: string; repository: string },
  name: ActionsSecretName,
  value: string,
): Promise<void> {
  const result = await host.run(
    "gh",
    ["secret", "set", name, "--repo", `${GITHUB_HOST}/${target.repository}`],
    { cwd: target.cwd, input: value },
  );
  if (result?.exitCode !== 0) {
    const detail = outputTail(result?.stderr ?? "", value);
    throw new CliError(
      `GitHub Actions の secret ${name} を登録できません。${detail && `\n${detail}`}`,
    );
  }
}

/** 手で登録するときのコマンド。値は含めず、`gh` の入力欄に貼り付けてもらう。 */
export function manualCommands(repository = "<owner>/<repo>"): string {
  return ACTIONS_SECRETS.map(
    (name) => `  gh secret set ${name} --repo ${GITHUB_HOST}/${repository}`,
  ).join("\n");
}
