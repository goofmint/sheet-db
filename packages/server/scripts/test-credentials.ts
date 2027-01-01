import { z } from "zod";
import { toBase64Url } from "../src/encoding/base64.ts";
import { cryptoRandomBytes } from "../src/parse/index.ts";

/**
 * `get-test-credentials.mjs` の処理のうち、入出力を伴わない部分。
 * `gh` の起動は引数で受け取り、ここでは結果の解釈だけを行う。
 * Node が型を取り除いて直接読み込むため、消去できない構文（enum など）は使わない。
 */

const SPREADSHEETS_ENDPOINT = "https://sheets.googleapis.com/v4/spreadsheets";
const REQUEST_TIMEOUT_MS = 30_000;

export const TEST_SPREADSHEET_TITLE = "sheetdb-test";

/** `state` や PKCE の code_verifier に使う、推測できない文字列。 */
export const randomToken = () => toBase64Url(cryptoRandomBytes(32));

/** PKCE の code_challenge（S256）を求める。 */
export async function codeChallengeOf(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return toBase64Url(new Uint8Array(digest));
}

const clientEnvSchema = z.object({
  GOOGLE_CLIENT_ID: z.string().min(1),
  GOOGLE_CLIENT_SECRET: z.string().min(1),
});

/** OAuth クライアントの情報を環境変数から読む。エラーには入力値を含めない。 */
export function readClientCredentials(
  env: Readonly<Record<string, string | undefined>>,
): { clientId: string; clientSecret: string } {
  const { data } = clientEnvSchema.safeParse(env);
  if (!data) {
    throw new Error(
      "環境変数 GOOGLE_CLIENT_ID と GOOGLE_CLIENT_SECRET を指定してください",
    );
  }
  return {
    clientId: data.GOOGLE_CLIENT_ID,
    clientSecret: data.GOOGLE_CLIENT_SECRET,
  };
}

/** 想定外の文字列を端末に出さないよう、OAuth エラーコードの形だけを通す。 */
const oauthErrorSchema = z
  .string()
  .regex(/^[a-z_]{1,64}$/)
  .catch("unknown_error");

export type CallbackResult =
  | { type: "code"; code: string }
  /** Google が返したエラー。`access_denied` など */
  | { type: "denied"; error: string }
  /** favicon の要求や `state` の一致しない要求。待ち受けを続ける */
  | { type: "ignored" };

/** ローカルで受けた要求が、開始した認可への応答かを確かめて結果を取り出す。 */
export function parseCallback(
  requestUrl: string,
  redirectUri: string,
  state: string,
): CallbackResult {
  const expected = new URL(redirectUri);
  const url = URL.parse(requestUrl, expected);
  if (
    url?.pathname !== expected.pathname ||
    url.searchParams.get("state") !== state
  ) {
    return { type: "ignored" };
  }
  const code = url.searchParams.get("code");
  if (code) return { type: "code", code };
  return {
    type: "denied",
    error: oauthErrorSchema.parse(url.searchParams.get("error")),
  };
}

const createdSchema = z.object({ spreadsheetId: z.string().min(1) });

/** テスト用のスプレッドシートを作り、その ID を返す。応答の本文はエラーに含めない。 */
export async function createTestSpreadsheet(
  accessToken: string,
  fetchFn: typeof fetch = fetch,
): Promise<string> {
  const response = await fetchFn(
    `${SPREADSHEETS_ENDPOINT}?fields=spreadsheetId`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ properties: { title: TEST_SPREADSHEET_TITLE } }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
  );
  if (!response.ok) {
    throw new Error(
      `スプレッドシートを作成できません（HTTP ${response.status}）。` +
        "Google Cloud のプロジェクトで Google Sheets API が有効か確認してください",
    );
  }
  const created = createdSchema.safeParse(
    await response.json().catch(() => undefined),
  );
  if (!created.success) {
    throw new Error("スプレッドシートの作成の応答を解釈できません");
  }
  return created.data.spreadsheetId;
}

const optionsSchema = z.array(z.enum(["--register", "--run"]));

/** コマンドラインの指定を読む。エラーには入力値を含めない。 */
export function parseOptions(args: readonly string[]): {
  register: boolean;
  run: boolean;
} {
  const { data } = optionsSchema.safeParse(args);
  if (!data) {
    throw new Error("使えるオプションは --register と --run だけです");
  }
  const register = data.includes("--register");
  const run = data.includes("--run");
  if (run && !register) {
    throw new Error("--run は --register と一緒に指定してください");
  }
  return { register, run };
}

/** 結合テストに使うシークレットの名前と値。 */
export const testSecrets = (values: {
  spreadsheetId: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}) => ({
  TEST_SPREADSHEET_ID: values.spreadsheetId,
  TEST_GOOGLE_CLIENT_ID: values.clientId,
  TEST_GOOGLE_CLIENT_SECRET: values.clientSecret,
  TEST_GOOGLE_REFRESH_TOKEN: values.refreshToken,
});

/** `gh` の実行結果。`spawnSync` の戻り値のうち使うものだけ。起動できなければ `error` が入る */
export interface GhResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error | undefined;
}

/** `gh` を実行する。`input` は標準入力に渡す。 */
export type Gh = (args: readonly string[], input?: string) => GhResult;

type Log = (message: string) => void;

const WORKFLOW = "integration.yml";
const RUN_LOOKUP_ATTEMPTS = 10;
const RUN_LOOKUP_INTERVAL_MS = 2_000;

/** `gh` を実行して標準出力を返す。失敗したら `failure` に `gh` の説明を添えたエラーにする。 */
function runGh(
  gh: Gh,
  args: readonly string[],
  failure: string,
  input?: string,
): string {
  const { status, stdout, stderr, error } = gh(args, input);
  if (error) {
    throw new Error(
      "gh を実行できません。GitHub CLI（https://cli.github.com）がインストールされているか確認してください",
    );
  }
  if (status !== 0) {
    // gh は受け取った値を表示しないが、念のため伏せる
    const detail = (input ? stderr.replaceAll(input, "***") : stderr).trim();
    throw new Error(detail ? `${failure}\n${detail}` : failure);
  }
  return stdout;
}

function parseJson<T>(schema: z.ZodType<T>, text: string): T {
  try {
    return schema.parse(JSON.parse(text));
  } catch {
    throw new Error("gh の出力を解釈できません");
  }
}

const repositorySchema = z.object({ url: z.url() });

/** `gh` にログイン済みかを確かめ、カレントリポジトリの GitHub 上の URL を返す。 */
export function resolveRepository(gh: Gh): string {
  runGh(
    gh,
    ["auth", "status"],
    "gh にログインしていません。gh auth login を実行してください",
  );
  const output = runGh(
    gh,
    ["repo", "view", "--json", "url"],
    "GitHub のリポジトリを特定できません。GitHub の remote があるリポジトリの中で実行してください",
  );
  return parseJson(repositorySchema, output).url;
}

/** GitHub Actions のシークレットに登録する。値は標準入力で渡し、引数にも出力にも含めない。 */
export function registerSecrets(
  gh: Gh,
  repository: string,
  secrets: Readonly<Record<string, string>>,
  log: Log,
): void {
  for (const [name, value] of Object.entries(secrets)) {
    runGh(
      gh,
      ["secret", "set", name, "--repo", repository],
      `${name} を登録できません。原因を取り除き、もう一度実行して 4 つとも登録し直してください`,
      value,
    );
    log(`登録しました: ${name}`);
  }
}

const runsSchema = z.array(z.object({ databaseId: z.number(), url: z.url() }));

/**
 * 結合テストのワークフローを開始し、その実行の URL を返す。
 * 実行は少し遅れて一覧に現れるため、開始前に無かったものが出るまで待つ。現れなければ undefined。
 */
export async function startIntegrationRun(
  gh: Gh,
  repository: string,
  sleep: (ms: number) => Promise<void> = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<string | undefined> {
  const target = [WORKFLOW, "--repo", repository];
  const listRuns = () =>
    parseJson(
      runsSchema,
      runGh(
        gh,
        [
          ...["run", "list", "--workflow", ...target],
          ...["--event", "workflow_dispatch", "--json", "databaseId,url"],
        ],
        `${WORKFLOW} の実行の一覧を取得できません`,
      ),
    );

  const known = new Set(listRuns().map((run) => run.databaseId));
  runGh(
    gh,
    ["workflow", "run", ...target],
    `${WORKFLOW} の実行を開始できません`,
  );
  for (let attempt = 0; attempt < RUN_LOOKUP_ATTEMPTS; attempt++) {
    await sleep(RUN_LOOKUP_INTERVAL_MS);
    const started = listRuns().find((run) => !known.has(run.databaseId));
    if (started) return started.url;
  }
  return undefined;
}
