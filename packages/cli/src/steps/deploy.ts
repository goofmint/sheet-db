import { SECRET_NAMES } from "@sheetdb/shared";
import { CliError } from "../errors.ts";
import {
  assertMasterKeyAvailable,
  ensureGeneratedSecrets,
} from "../secrets/generate.ts";
import {
  applyMigrations,
  createDatabase,
  deployWorker,
  putSecret,
  writeSettings,
} from "../wrangler/commands.ts";
import { updateWranglerConfig } from "../wrangler/config-file.ts";
import type { SetupStep } from "./step.ts";

/**
 * D1 の作成・マイグレーション・設定の書き込み・Secret の登録・デプロイを行う。
 * 途中で失敗しても再実行で続きから進めるよう、外部の状態が変わるたびに設定を保存する。
 */
export const deployStep: SetupStep = {
  id: "deploy",
  async run(ctx) {
    const { config, interactive, prompter, saveConfig, wrangler } = ctx;
    const { workerName, customDomain } = config;
    if (workerName === undefined) {
      throw new CliError("Worker 名が決まっていません。");
    }
    assertMasterKeyAvailable(ctx);
    await saveConfig();

    if (config.d1DatabaseId === undefined) {
      const name = `${workerName}-db`;
      prompter.info(`D1 データベース ${name} を作成しています。`);
      config.d1DatabaseId = await createDatabase(wrangler, name);
      await saveConfig();
    }
    await updateWranglerConfig(wrangler.configPath, {
      databaseId: config.d1DatabaseId,
      workerName,
    });

    prompter.info("D1 のマイグレーションを適用しています。");
    await applyMigrations(wrangler);
    prompter.info("設定を D1 に書き込んでいます。");
    await writeSettings(wrangler, config.settings);

    ensureGeneratedSecrets(ctx);
    for (const name of SECRET_NAMES) {
      const value = ctx.answers[name];
      if (value === undefined) {
        continue;
      }
      prompter.info(`Secret ${name} を登録しています。`);
      await putSecret(wrangler, workerName, name, value);
      if (!config.secrets.includes(name)) {
        config.secrets.push(name);
        await saveConfig();
      }
    }

    prompter.info("Worker をデプロイしています。");
    config.endpoint = await deployWorker(wrangler, {
      workerName,
      customDomain,
      interactive,
    });
    await saveConfig();
    prompter.info(`デプロイしました: ${config.endpoint}`);
  },
};
