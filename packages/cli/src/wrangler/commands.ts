import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { SecretName } from "@sheetdb/shared";
import { z } from "zod";
import { databaseIdSchema, type SheetDbConfig } from "../config/schema.ts";
import { buildSettingsSql } from "../config/settings-sql.ts";
import { CliError } from "../errors.ts";
import type { Wrangler, WranglerResult } from "./runner.ts";

/** 利用者に案内するときの wrangler の呼び出し方（リポジトリのルートで実行する）。 */
export const WRANGLER_COMMAND = "pnpm --filter @sheetdb/server exec wrangler";

const MAX_DETAIL_LINES = 20;

/** 失敗した wrangler の出力の末尾を付けたエラーを作る。`secret` は伏せ字にする。 */
function commandError(
  summary: string,
  { exitCode, stderr }: WranglerResult,
  secret?: string,
): CliError {
  let detail = stripVTControlCharacters(stderr).trim();
  if (secret) {
    detail = detail.replaceAll(secret, "***");
  }
  detail = detail.split("\n").slice(-MAX_DETAIL_LINES).join("\n");
  return new CliError(
    `${summary}（wrangler の終了コード ${exitCode}）${detail && `\n${detail}`}`,
  );
}

function parseJson<T>(schema: z.ZodType<T>, text: string): T | undefined {
  try {
    return schema.safeParse(JSON.parse(text)).data;
  } catch {
    return undefined;
  }
}

const whoamiSchema = z.object({
  loggedIn: z.boolean(),
  accounts: z.array(z.object({ id: z.string(), name: z.string() })).default([]),
});

export type Account = z.output<typeof whoamiSchema>["accounts"][number];

/** ログイン中の Cloudflare アカウントを返す。未ログインならエラーにする。 */
export async function getAccounts(wrangler: Wrangler): Promise<Account[]> {
  const result = await wrangler.run(["whoami", "--json"]);
  const status = parseJson(whoamiSchema, result.stdout);
  if (status?.loggedIn === false) {
    throw new CliError(
      `Cloudflare にログインしていません。次のコマンドでログインしてから、もう一度実行してください。\n  ${WRANGLER_COMMAND} login`,
    );
  }
  if (result.exitCode !== 0 || status === undefined) {
    throw commandError("Cloudflare のログイン状態を確認できません。", result);
  }
  return status.accounts;
}

const databaseListSchema = z.array(
  z.object({ name: z.string(), uuid: databaseIdSchema }),
);

/** D1 データベースを作成し、ID を返す。同名のデータベースは流用しない。 */
export async function createDatabase(
  wrangler: Wrangler,
  name: string,
): Promise<string> {
  const created = await wrangler.run(["d1", "create", name]);
  if (created.exitCode !== 0) {
    const error = commandError(
      `D1 データベース ${name} を作成できません。`,
      created,
    );
    throw /already exists/i.test(created.stderr)
      ? new CliError(
          `${error.message}\n既存のデータベースを使う場合は、\`${WRANGLER_COMMAND} d1 list\` で ID を調べ、設定ファイルに "d1DatabaseId" として書いてから再実行してください。`,
        )
      : error;
  }
  // d1 create には --json が無い。表示される設定例から読み、読めなければ一覧から探す
  const shown = /database_id"?\s*[=:]\s*"([0-9a-f-]{36})"/i.exec(
    stripVTControlCharacters(created.stdout),
  )?.[1];
  if (shown !== undefined) {
    return shown;
  }
  const listed = await wrangler.run(["d1", "list", "--json"]);
  const found = parseJson(databaseListSchema, listed.stdout)?.find(
    (database) => database.name === name,
  );
  if (!found) {
    throw new CliError(
      `D1 データベース ${name} を作成しましたが、ID を取得できません。\`${WRANGLER_COMMAND} d1 list\` で ID を調べ、設定ファイルに "d1DatabaseId" として書いてから再実行してください。`,
    );
  }
  return found.uuid;
}

/** 未適用のマイグレーションをリモートの D1 に適用する。 */
export async function applyMigrations(wrangler: Wrangler): Promise<void> {
  const result = await wrangler.run([
    "d1",
    "migrations",
    "apply",
    "DB",
    "--remote",
  ]);
  if (result.exitCode !== 0) {
    throw commandError("D1 のマイグレーションに失敗しました。", result);
  }
}

/**
 * 設定ファイルの `settings` をリモートの D1 `configs` に反映する。
 * SQL は一時ファイルで渡し、終わったら削除する。
 */
export async function writeSettings(
  wrangler: Wrangler,
  settings: SheetDbConfig["settings"],
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "sheetdb-settings-"));
  try {
    const path = join(directory, "settings.sql");
    await writeFile(path, buildSettingsSql(settings), { mode: 0o600 });
    const result = await wrangler.run([
      "d1",
      "execute",
      "DB",
      "--remote",
      "--yes",
      "--file",
      path,
    ]);
    if (result.exitCode !== 0) {
      throw commandError("設定を D1 に書き込めません。", result);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Workers Secret を登録する。値は標準入力で渡す。 */
export async function putSecret(
  wrangler: Wrangler,
  workerName: string,
  name: SecretName,
  value: string,
): Promise<void> {
  const result = await wrangler.run(
    ["secret", "put", name, "--name", workerName],
    { input: value },
  );
  if (result.exitCode !== 0) {
    const error = commandError(
      `Secret ${name} を登録できません。`,
      result,
      value,
    );
    // 最初の Secret の登録で Worker が作られるため、サブドメインが無いとここで失敗する
    throw /\b10063\b/.test(result.stderr)
      ? new CliError(
          `${error.message}\nアカウントに workers.dev のサブドメインがありません。https://dash.cloudflare.com/?to=/:account/workers/onboarding で登録してから、再実行してください。未登録のキーは生成し直すので、今回表示した値は使わないでください。`,
        )
      : error;
  }
}

const deployEventSchema = z.object({
  type: z.literal("deploy"),
  /** 中断したときは null。その場合は検証で弾かれ、完了したデプロイとして扱わない。 */
  version_id: z.string(),
  targets: z.array(z.string()).default([]),
});

export interface DeployOptions {
  workerName: string;
  customDomain?: string | undefined;
  /** wrangler の確認に利用者が端末で応答できるか。 */
  interactive: boolean;
}

/** Worker をデプロイし、公開 URL のオリジンを返す。 */
export async function deployWorker(
  wrangler: Wrangler,
  { workerName, customDomain, interactive }: DeployOptions,
): Promise<string> {
  const args = ["deploy", "--name", workerName];
  if (customDomain !== undefined) {
    args.push("--domain", customDomain);
  }
  const result = await wrangler.run(args, { interactive });
  if (result.exitCode !== 0) {
    throw commandError("Worker のデプロイに失敗しました。", result);
  }
  // 確認を断ったときなど、wrangler はデプロイせずに終了コード 0 で終わることがある
  const deployed = result.events
    .split("\n")
    .flatMap((line) => parseJson(deployEventSchema, line) ?? []);
  if (deployed.length === 0) {
    throw new CliError(
      "Worker のデプロイが完了していません。もう一度 sheetdb init を実行してください。",
    );
  }
  if (customDomain !== undefined) {
    return `https://${customDomain}`;
  }
  const url = deployed
    .flatMap(({ targets }) => targets)
    .find((target) => /^https:\/\/[a-z0-9.-]+\.workers\.dev$/.test(target));
  if (url === undefined) {
    throw new CliError(
      "デプロイしましたが、workers.dev の URL を取得できません。workers.dev を有効にするか、カスタムドメインを指定して再実行してください。",
    );
  }
  return url;
}
