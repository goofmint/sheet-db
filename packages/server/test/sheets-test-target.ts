/** Google Sheets との結合テストの接続先。 */
export interface SheetsTestTarget {
  spreadsheetId: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

/** 環境変数から接続先を作る。1 つでも無いか空なら undefined（テストは実行しない）。 */
export function sheetsTestFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): SheetsTestTarget | undefined {
  const {
    TEST_SPREADSHEET_ID: spreadsheetId,
    TEST_GOOGLE_CLIENT_ID: clientId,
    TEST_GOOGLE_CLIENT_SECRET: clientSecret,
    TEST_GOOGLE_REFRESH_TOKEN: refreshToken,
  } = env;
  return spreadsheetId && clientId && clientSecret && refreshToken
    ? { spreadsheetId, clientId, clientSecret, refreshToken }
    : undefined;
}
