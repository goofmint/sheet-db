import type { Account } from "../wrangler/commands.ts";
import { findAccountId, readWranglerConfig } from "../wrangler/config-file.ts";
import type { Wrangler } from "../wrangler/runner.ts";

/**
 * wrangler が操作するアカウントの ID を返す。1 つに決まらなければ `undefined`。
 * `wrangler.toml`、環境変数、ログイン中のアカウントの順に探す（wrangler と同じ）。
 */
export async function resolveAccountId(
  wrangler: Wrangler,
  accounts: readonly Account[],
): Promise<string | undefined> {
  const configured =
    findAccountId(await readWranglerConfig(wrangler.configPath)) ||
    process.env["CLOUDFLARE_ACCOUNT_ID"];
  if (configured) {
    return configured;
  }
  return accounts.length === 1 ? accounts[0]?.id : undefined;
}
