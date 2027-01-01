import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CancelledError, CliError } from "../errors.ts";

export interface WranglerOptions {
  /** 標準入力に渡す文字列。秘匿情報は引数ではなくここで渡す。 */
  input?: string;
  /**
   * true なら端末をそのまま渡し、wrangler の表示と確認に利用者が直接応答する。
   * このとき `stdout` / `stderr` は空になる。
   */
  interactive?: boolean;
}

export interface WranglerResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** wrangler が構造化出力ファイル（ND-JSON）に書いた内容。無ければ空文字。 */
  events: string;
}

/** wrangler の実行環境。テストでは差し替える。 */
export interface Wrangler {
  /** サーバーの `wrangler.toml` の絶対パス。 */
  readonly configPath: string;
  run(
    args: readonly string[],
    options?: WranglerOptions,
  ): Promise<WranglerResult>;
}

/**
 * `starts` のそれぞれから親ディレクトリへたどり、最初に見つけたサーバーの `wrangler.toml` を返す。
 * npx で実行した CLI はリポジトリの外に置かれるため、CLI の場所だけでは見つからない。
 */
export function findServerConfig(...starts: string[]): string {
  for (const start of starts) {
    let directory = start;
    for (;;) {
      const path = join(directory, "packages", "server", "wrangler.toml");
      if (existsSync(path)) {
        return path;
      }
      const parent = dirname(directory);
      if (parent === directory) {
        break;
      }
      directory = parent;
    }
  }
  throw new CliError(
    "packages/server/wrangler.toml が見つかりません。SheetDB のリポジトリを取得し、そのディレクトリで実行してください。",
  );
}

/** `wrangler.toml` のあるパッケージが依存する wrangler の実行ファイルを返す。 */
function resolveWranglerScript(configPath: string): string {
  const script = join(
    dirname(configPath),
    "node_modules",
    "wrangler",
    "bin",
    "wrangler.js",
  );
  if (!existsSync(script)) {
    throw new CliError(
      "wrangler が見つかりません。リポジトリのルートで pnpm install を実行してください。",
    );
  }
  return script;
}

/** 子プロセスで wrangler を実行する。シェルは介さない。 */
export function createWrangler(
  configPath: string,
  script = resolveWranglerScript(configPath),
): Wrangler {
  async function execute(
    args: readonly string[],
    { input = "", interactive = false }: WranglerOptions,
    eventsPath: string,
  ): Promise<Omit<WranglerResult, "events">> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [script, ...args], {
        cwd: dirname(configPath),
        env: { ...process.env, WRANGLER_OUTPUT_FILE_PATH: eventsPath },
        stdio: interactive ? "inherit" : "pipe",
      });
      let stdout = "";
      let stderr = "";
      child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
        stderr += chunk;
      });
      // 入力を読まずに終了した場合の EPIPE は、終了コードで判断するため無視する
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(input);
      child.on("error", () => {
        reject(new CliError("wrangler を起動できません。"));
      });
      child.on("close", (code, signal) => {
        if (signal === "SIGINT") {
          reject(new CancelledError());
          return;
        }
        resolve({ exitCode: code ?? 1, stdout, stderr });
      });
    });
  }

  return {
    configPath,
    async run(args, options = {}) {
      const directory = await mkdtemp(join(tmpdir(), "sheetdb-wrangler-"));
      try {
        const eventsPath = join(directory, "events.ndjson");
        const result = await execute(args, options, eventsPath);
        const events = await readFile(eventsPath, "utf8").catch(() => "");
        return { ...result, events };
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  };
}
