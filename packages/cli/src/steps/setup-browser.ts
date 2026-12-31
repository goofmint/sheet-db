import { CliError } from "../errors.ts";
import {
  issueSetupUrl,
  PARSE_BASE_PATH,
  waitForCompletion,
} from "../setup/client.ts";
import type { SetupContext, SetupStep } from "./step.ts";

const LATER =
  "Google 連携は行っていません。行うには、対話モードで sheetdb init を実行してください。";

function required(value: string): string | undefined {
  return /^\S+$/.test(value.trim())
    ? undefined
    : "空白を含まない値を入力してください";
}

/**
 * サーバーの認証に使う値を決める。登録済みの Secret は読み出せないため、
 * 今回の実行で生成していなければ質問する。
 */
async function credentials({ answers, prompter }: SetupContext) {
  const applicationId =
    answers.APPLICATION_ID ??
    (await prompter.text({ message: "Application ID", validate: required }));
  const masterKey =
    answers.MASTER_KEY ??
    (await prompter.password({ message: "マスターキー", validate: required }));
  return { applicationId: applicationId.trim(), masterKey: masterKey.trim() };
}

/** ブラウザで Google 連携を行ってもらい、完了を待って接続情報を表示する。 */
export const setupBrowserStep: SetupStep = {
  id: "setup-browser",
  async run(ctx) {
    const { answers, config, host, interactive, prompter } = ctx;
    const { endpoint } = config;
    if (endpoint === undefined) {
      throw new CliError("デプロイ先の URL が決まっていません。");
    }
    if (!interactive) {
      prompter.info(`エンドポイント: ${endpoint}${PARSE_BASE_PATH}\n${LATER}`);
      return;
    }
    const generated =
      answers.APPLICATION_ID !== undefined && answers.MASTER_KEY !== undefined;
    if (
      !generated &&
      !(await prompter.confirm({
        message:
          "ブラウザで Google 連携を行いますか？（登録済みの Application ID とマスターキーの入力が必要です）",
        initialValue: true,
      }))
    ) {
      prompter.info(LATER);
      return;
    }

    const server = { endpoint, ...(await credentials(ctx)) };
    prompter.info("Worker の準備ができるのを待っています。");
    const url = await issueSetupUrl(host, server);
    prompter.info(
      (await host.openBrowser(url))
        ? "ブラウザで開いた画面で Google 連携を完了してください（30 分以内）。"
        : `ブラウザを開けません。次の URL を開いて Google 連携を完了してください（30 分以内）。\n${url}`,
    );
    await waitForCompletion(host, server);

    prompter.info(
      [
        "セットアップが完了しました。",
        `エンドポイント: ${endpoint}${PARSE_BASE_PATH}`,
        `Application ID: ${server.applicationId}`,
        `マスターキー: ${server.masterKey}`,
      ].join("\n"),
    );
  },
};
