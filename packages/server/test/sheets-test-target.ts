import { z } from "zod";

const required = z.string().min(1);
const targetSchema = z
  .object({
    TEST_SPREADSHEET_ID: required,
    TEST_GOOGLE_CLIENT_ID: required,
    TEST_GOOGLE_CLIENT_SECRET: required,
    TEST_GOOGLE_REFRESH_TOKEN: required,
  })
  .transform((env) => ({
    spreadsheetId: env.TEST_SPREADSHEET_ID,
    clientId: env.TEST_GOOGLE_CLIENT_ID,
    clientSecret: env.TEST_GOOGLE_CLIENT_SECRET,
    refreshToken: env.TEST_GOOGLE_REFRESH_TOKEN,
  }));

/** Google Sheets との結合テストの接続先。 */
export type SheetsTestTarget = z.output<typeof targetSchema>;

/** 環境変数から接続先を作る。1 つでも無いか空なら undefined（テストは実行しない）。 */
export function sheetsTestFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): SheetsTestTarget | undefined {
  return targetSchema.safeParse(env).data;
}
