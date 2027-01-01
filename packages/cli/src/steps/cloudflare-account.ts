import { resolveAccountId } from "../cloudflare/account.ts";
import { CliError } from "../errors.ts";
import { getAccounts } from "../wrangler/commands.ts";
import type { SetupStep } from "./step.ts";

/** Cloudflare にログイン済みで、操作するアカウントが 1 つに決まることを確認する。 */
export const cloudflareAccountStep: SetupStep = {
  id: "cloudflare-account",
  async run({ prompter, wrangler }) {
    const accounts = await getAccounts(wrangler);
    if (
      accounts.length > 1 &&
      (await resolveAccountId(wrangler, accounts)) === undefined
    ) {
      throw new CliError(
        [
          "利用できる Cloudflare アカウントが複数あります。使うアカウントの ID を環境変数 CLOUDFLARE_ACCOUNT_ID に設定してから、もう一度実行してください。",
          ...accounts.map(({ id, name }) => `  ${id}  ${name}`),
        ].join("\n"),
      );
    }
    prompter.info("Cloudflare へのログインを確認しました。");
  },
};
