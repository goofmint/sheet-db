import { getTableColumns } from "drizzle-orm";
import {
  getTableConfig,
  SQLiteSyncDialect,
  type SQLiteTable,
} from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";
import {
  cacheRows,
  cacheSheets,
  configs,
  emailTokens,
  logs,
  sessions,
} from "./schema.ts";

const columnNames = (table: SQLiteTable) =>
  Object.values(getTableColumns(table)).map((c) => c.name);

const indexes = (table: SQLiteTable) =>
  getTableConfig(table).indexes.map(({ config }) => ({
    name: config.name,
    columns: config.columns.map((c) => ("name" in c ? c.name : c)),
  }));

describe("DB スキーマ", () => {
  it.each<[string, SQLiteTable, string[]]>([
    ["configs", configs, ["key", "value", "created_at", "updated_at"]],
    [
      "sessions",
      sessions,
      ["token", "user_object_id", "created_at", "expires_at"],
    ],
    [
      "email_tokens",
      emailTokens,
      ["token", "user_object_id", "kind", "email", "expires_at"],
    ],
    [
      "cache_sheets",
      cacheSheets,
      [
        "sheet_name",
        "columns",
        "row_count",
        "fetched_at",
        "expires_at",
        "refresh_started_at",
        "last_write_at",
      ],
    ],
    [
      "cache_rows",
      cacheRows,
      [
        "sheet_name",
        "object_id",
        "row_number",
        "data",
        "public_read",
        "public_update",
        "public_delete",
        "users_read",
        "users_update",
        "users_delete",
        "groups_read",
        "groups_update",
        "groups_delete",
        "created_at",
        "updated_at",
      ],
    ],
    ["logs", logs, ["id", "ts", "level", "event", "request_id", "fields"]],
  ])("%s のカラムが設計と一致する", (name, table, columns) => {
    expect(getTableConfig(table).name).toBe(name);
    expect(columnNames(table)).toEqual(columns);
  });

  it("NULL を許すのはメールトークンの宛先、cache_sheets の再取得と書き込みの時刻、ログの要求 ID だけ", () => {
    const tables: SQLiteTable[] = [
      configs,
      sessions,
      emailTokens,
      cacheSheets,
      cacheRows,
      logs,
    ];
    const nullable = tables
      .flatMap((table) => getTableConfig(table).columns)
      .filter((c) => !c.notNull)
      .map((c) => c.name);

    expect(nullable).toEqual([
      "email",
      "refresh_started_at",
      "last_write_at",
      "request_id",
    ]);
  });

  it("cache_rows の主キーは sheet_name と object_id の複合キー", () => {
    const [pk] = getTableConfig(cacheRows).primaryKeys;

    expect(pk?.columns.map((c) => c.name)).toEqual(["sheet_name", "object_id"]);
  });

  it("設計どおりのインデックスを持つ", () => {
    expect(indexes(cacheRows)).toEqual([
      { name: "cache_rows_sheet_row", columns: ["sheet_name", "row_number"] },
      {
        name: "cache_rows_sheet_updated",
        columns: ["sheet_name", "updated_at"],
      },
    ]);
    expect(indexes(sessions)).toEqual([
      { name: "sessions_user", columns: ["user_object_id"] },
    ]);
    expect(indexes(logs)).toEqual([
      { name: "logs_ts", columns: ["ts"] },
      { name: "logs_level_ts", columns: ["level", "ts"] },
    ]);
  });

  it("ACL カラムの既定値は権限なし", () => {
    const c = getTableColumns(cacheRows);

    for (const flag of [c.publicRead, c.publicUpdate, c.publicDelete]) {
      expect(flag.default).toBe(false);
    }
    for (const ids of [
      c.usersRead,
      c.usersUpdate,
      c.usersDelete,
      c.groupsRead,
      c.groupsUpdate,
      c.groupsDelete,
    ]) {
      expect(ids.default).toEqual([]);
    }
  });

  it("email_tokens.kind は reset / verify に制限する", () => {
    const [kindCheck] = getTableConfig(emailTokens).checks;

    expect(kindCheck?.name).toBe("email_tokens_kind");
    expect(new SQLiteSyncDialect().sqlToQuery(kindCheck!.value).sql).toBe(
      `"email_tokens"."kind" IN ('reset', 'verify')`,
    );
  });
});
