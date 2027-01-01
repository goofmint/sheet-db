import { readConfig } from "../config/io.ts";
import { CliError } from "../errors.ts";
import { readDatabaseId, readWranglerConfig } from "../wrangler/config-file.ts";

export interface DeployTarget {
  workerName: string;
  customDomain?: string | undefined;
}

/**
 * コミット済みの設定ファイルから再デプロイ先を読む。
 * 別の D1 に接続しないよう、`wrangler.toml` の `database_id` と一致することも確かめる。
 * `.github/workflows/deploy.yml` が、ビルドせずにこのファイルを直接読み込んで使う。
 */
export async function readDeployTarget(
  configPath: string,
  wranglerConfigPath: string,
): Promise<DeployTarget> {
  const config = await readConfig(configPath);
  if (config === undefined) {
    throw new CliError(`設定ファイルがありません: ${configPath}`);
  }
  const { workerName, customDomain, d1DatabaseId } = config;
  if (d1DatabaseId === undefined) {
    throw new CliError(
      `${configPath} に d1DatabaseId がありません。sheetdb init を最後まで実行し、更新されたファイルをコミットしてください。`,
    );
  }
  const databaseId = readDatabaseId(
    await readWranglerConfig(wranglerConfigPath),
  );
  if (databaseId?.toLowerCase() !== d1DatabaseId.toLowerCase()) {
    throw new CliError(
      `${configPath} の d1DatabaseId と ${wranglerConfigPath} の database_id が一致しません。sheetdb init が更新した両方のファイルをコミットしてください。`,
    );
  }
  return { workerName, customDomain };
}
