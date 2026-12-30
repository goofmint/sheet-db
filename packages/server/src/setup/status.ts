import { getConfigs, type ConfigEnv } from "../config/index.ts";
import type { Db } from "../db/index.ts";

export interface SetupStatus {
  state: "pending" | "completed";
  /** 選択済みのスプレッドシート。完了前でも、保存されていれば返す。 */
  spreadsheetId?: string;
  /** 完了日時（ISO 8601）。`completed` のときだけ返す。 */
  completedAt?: string;
}

/**
 * セットアップの状態を返す。完了処理はトークンを削除するため、トークンが
 * 残っている間は期限切れでも `pending`。再セットアップの放置を完了と誤認しない。
 */
export async function getSetupStatus(
  db: Db,
  env: ConfigEnv,
): Promise<SetupStatus> {
  const config = await getConfigs(db, env, [
    "spreadsheet_id",
    "setup_token_hash",
    "setup_completed_at",
  ]);
  const { spreadsheet_id: spreadsheetId, setup_completed_at: completedAt } =
    config;
  const completed =
    spreadsheetId !== undefined &&
    completedAt !== undefined &&
    config.setup_token_hash === undefined;
  return {
    state: completed ? "completed" : "pending",
    ...(spreadsheetId !== undefined && { spreadsheetId }),
    ...(completed && {
      completedAt: new Date(completedAt * 1000).toISOString(),
    }),
  };
}
