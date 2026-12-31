import { settingsSchema, type SheetDbConfig } from "./schema.ts";

type Settings = SheetDbConfig["settings"];

/** SQL の文字列リテラルにする。NUL は表せないため、`settingsSchema` で拒否している。 */
const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;

/**
 * `settings` を D1 `configs` に反映する SQL を作る（設計 §8.1.3）。
 * 設定ファイルを正とし、`settings` に書けるキーのうち値の無いものは削除する。
 * それ以外のキー（`google_refresh_token` など）には触れない。
 */
export function buildSettingsSql(settings: Settings, now = Date.now()): string {
  const seconds = Math.floor(now / 1000);
  const keys = settingsSchema.keyof().options;
  const missing = keys.filter((key) => settings[key] === undefined);
  const statements = keys.flatMap((key) => {
    const value = settings[key];
    return value === undefined
      ? []
      : `INSERT INTO configs (key, value, created_at, updated_at) VALUES (${quote(key)}, ${quote(String(value))}, ${seconds}, ${seconds}) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at;`;
  });
  if (missing.length > 0) {
    statements.unshift(
      `DELETE FROM configs WHERE key IN (${missing.map(quote).join(", ")});`,
    );
  }
  return `${statements.join("\n")}\n`;
}
