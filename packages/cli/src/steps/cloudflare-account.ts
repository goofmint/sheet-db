import type { SetupStep } from "./step.ts";

/** Cloudflare のログイン確認。T9-2 で `wrangler whoami` による確認に置き換える。 */
export const cloudflareAccountStep: SetupStep = {
  id: "cloudflare-account",
  run({ prompter }) {
    prompter.info(
      "Cloudflare のログイン状態はまだ自動で確認しません。`wrangler whoami` で確認してください。",
    );
    return Promise.resolve();
  },
};
