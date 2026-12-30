import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  Wrangler,
  WranglerOptions,
  WranglerResult,
} from "../src/wrangler/runner.ts";
import { tempDir } from "./temp-dir.ts";

export const DATABASE_ID = "11111111-2222-4333-8444-555555555555";
export const WORKERS_DEV_URL = "https://my-app.example.workers.dev";

export const WRANGLER_TOML = `name = "sheetdb"

[[d1_databases]]
binding = "DB"
# プレースホルダー
database_id = "00000000-0000-0000-0000-000000000000"
migrations_dir = "drizzle"

[[send_email]]
name = "EMAIL"
`;

type Handler = (
  args: readonly string[],
  options: WranglerOptions,
) => Partial<WranglerResult> | undefined;

/** すべて成功するときの応答。 */
function succeed(args: readonly string[]): Partial<WranglerResult> {
  switch (args.slice(0, 2).join(" ")) {
    case "whoami --json":
      return {
        stdout: JSON.stringify({
          loggedIn: true,
          accounts: [{ id: "account-1", name: "Account 1" }],
        }),
      };
    case "d1 create":
      return { stdout: `[[d1_databases]]\ndatabase_id = "${DATABASE_ID}"\n` };
    case "deploy --name":
      return {
        events: `${JSON.stringify({ type: "deploy", version_id: "v1", targets: [WORKERS_DEV_URL] })}\n`,
      };
    default:
      return {};
  }
}

/**
 * 実際の wrangler を呼ばずに応答を返し、呼び出しを記録する。
 * `handler` が値を返した呼び出しは、その応答に置き換える。
 */
export async function createFakeWrangler(handler: Handler = () => undefined) {
  const configPath = join(await tempDir(), "wrangler.toml");
  await writeFile(configPath, WRANGLER_TOML);
  const calls: { args: readonly string[]; options: WranglerOptions }[] = [];
  const wrangler: Wrangler = {
    configPath,
    run(args, options = {}) {
      calls.push({ args, options });
      return Promise.resolve({
        exitCode: 0,
        stdout: "",
        stderr: "",
        events: "",
        ...(handler(args, options) ?? succeed(args)),
      });
    },
  };
  /** 実行されたコマンドを空白でつないだもの。 */
  const commands = () => calls.map(({ args }) => args.join(" "));
  return { wrangler, configPath, calls, commands };
}
