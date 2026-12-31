import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { settingsSchema } from "./schema.ts";
import { buildSettingsSql } from "./settings-sql.ts";

describe("buildSettingsSql", () => {
  let db: DatabaseSync;

  beforeEach(() => {
    db = new DatabaseSync(":memory:");
    db.exec(
      "CREATE TABLE configs (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
    );
  });

  const apply = (
    settings: Parameters<typeof buildSettingsSql>[0],
    seconds: number,
  ) => {
    db.exec(buildSettingsSql(settings, seconds * 1000 + 999));
  };
  const rows = () =>
    db
      .prepare("SELECT key, value, created_at, updated_at FROM configs")
      .all()
      .map((row) => Object.values(row))
      .sort();

  it("§8.3 の保存形式で書き込む", () => {
    apply(
      {
        cache_ttl_seconds: 1800,
        allow_create_sheet_via_api: false,
        verify_user_emails: true,
        app_name: "My App",
      },
      100,
    );
    expect(rows()).toEqual([
      ["allow_create_sheet_via_api", "false", 100, 100],
      ["app_name", "My App", 100, 100],
      ["cache_ttl_seconds", "1800", 100, 100],
      ["verify_user_emails", "true", 100, 100],
    ]);
  });

  it("値に含まれる引用符や改行を SQL として解釈しない", () => {
    const value = "a'); DROP TABLE configs; --\n''\"\\日本語";
    apply({ app_name: value }, 100);
    expect(rows()).toEqual([["app_name", value, 100, 100]]);
  });

  it("再実行では作成日時を残して更新し、無くなったキーを削除する", () => {
    apply({ app_name: "old", public_url: "https://example.com" }, 100);
    apply({ app_name: "new" }, 200);
    expect(rows()).toEqual([["app_name", "new", 100, 200]]);
  });

  it("settings に書けないキーには触れない", () => {
    db.exec(
      "INSERT INTO configs VALUES ('google_refresh_token', 'x', 1, 1), ('setup_token_hash', 'y', 1, 1)",
    );
    apply({}, 100);
    expect(rows()).toEqual([
      ["google_refresh_token", "x", 1, 1],
      ["setup_token_hash", "y", 1, 1],
    ]);
  });

  it("すべてのキーに値があれば削除しない", () => {
    const settings = Object.fromEntries(
      settingsSchema.keyof().options.map((key) => [key, "1"]),
    );
    const sql = buildSettingsSql(settings);
    expect(sql).not.toContain("DELETE");
    expect(sql.trimEnd().split("\n")).toHaveLength(
      settingsSchema.keyof().options.length,
    );
  });
});
