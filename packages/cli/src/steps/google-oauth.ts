import type { SetupStep } from "./step.ts";

/** Google OAuth クライアントの登録。T9-3 で入力と作成手順の表示に置き換える。 */
export const googleOAuthStep: SetupStep = {
  id: "google-oauth",
  run({ prompter }) {
    prompter.info(
      "Google OAuth クライアント ID / シークレットの登録にはまだ対応していません。この設定ファイルには書かないでください。",
    );
    return Promise.resolve();
  },
};
