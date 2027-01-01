import { LOG_LEVELS } from "@sheetdb/shared";
import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";

// INTEGER の時刻は Unix 秒。例外は 2 つで、logs の ts は Unix ミリ秒、cache_rows の
// created_at / updated_at はシート上の createdAt / updatedAt（ISO 8601 文字列）とする。

/** `email_tokens.kind` に入る値。 */
export const EMAIL_TOKEN_KINDS = ["reset", "verify"] as const;
export type EmailTokenKind = (typeof EMAIL_TOKEN_KINDS)[number];

/** 設定（設計 §8.3）。`google_refresh_token` などの値は暗号化済みの文字列が入る。 */
export const configs = sqliteTable("configs", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

/** ログインセッション（設計 §6.1）。 */
export const sessions = sqliteTable(
  "sessions",
  {
    token: text("token").primaryKey(),
    userObjectId: text("user_object_id").notNull(),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
  },
  (t) => [index("sessions_user").on(t.userObjectId)],
);

/** パスワードリセット・メール確認のトークン（設計 §6.3）。 */
export const emailTokens = sqliteTable(
  "email_tokens",
  {
    token: text("token").primaryKey(),
    userObjectId: text("user_object_id").notNull(),
    kind: text("kind", { enum: EMAIL_TOKEN_KINDS }).notNull(),
    /** `verify` のリンクを送った宛先。`reset` と、カラム追加前の行では NULL。 */
    email: text("email"),
    expiresAt: integer("expires_at").notNull(),
  },
  (t) => [check("email_tokens_kind", sql`${t.kind} IN ('reset', 'verify')`)],
);

/** シート単位のキャッシュ状態（設計 §5.1）。 */
export const cacheSheets = sqliteTable("cache_sheets", {
  sheetName: text("sheet_name").primaryKey(),
  /** ヘッダー行（カラム名の配列） */
  columns: text("columns", { mode: "json" }).$type<string[]>().notNull(),
  /** 最終行番号（空欄行を含む） */
  rowCount: integer("row_count").notNull(),
  fetchedAt: integer("fetched_at").notNull(),
  expiresAt: integer("expires_at").notNull(),
  /** 再取得の開始時刻。二重更新の防止に使う */
  refreshStartedAt: integer("refresh_started_at"),
  /** 行単位の更新を最後に反映した時刻。再取得との競合の検出に使う（設計 §5.3） */
  lastWriteAt: integer("last_write_at"),
});

const aclFlag = (name: string) =>
  integer(name, { mode: "boolean" }).notNull().default(false);
const aclIds = (name: string) =>
  text(name, { mode: "json" }).$type<string[]>().notNull().default([]);

/** 行単位のキャッシュ（設計 §5.1）。 */
export const cacheRows = sqliteTable(
  "cache_rows",
  {
    sheetName: text("sheet_name").notNull(),
    objectId: text("object_id").notNull(),
    rowNumber: integer("row_number").notNull(),
    /** ACL 以外のフィールド */
    data: text("data", { mode: "json" })
      .$type<Record<string, unknown>>()
      .notNull(),
    publicRead: aclFlag("public_read"),
    publicUpdate: aclFlag("public_update"),
    publicDelete: aclFlag("public_delete"),
    usersRead: aclIds("users_read"),
    usersUpdate: aclIds("users_update"),
    usersDelete: aclIds("users_delete"),
    groupsRead: aclIds("groups_read"),
    groupsUpdate: aclIds("groups_update"),
    groupsDelete: aclIds("groups_delete"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.sheetName, t.objectId] }),
    index("cache_rows_sheet_row").on(t.sheetName, t.rowNumber),
    index("cache_rows_sheet_updated").on(t.sheetName, t.updatedAt),
  ],
);

/** 構造化ログ（設計 §10.5）。マスク済みの内容だけを入れる。 */
export const logs = sqliteTable(
  "logs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    /** 出力した日時（Unix ミリ秒） */
    ts: integer("ts").notNull(),
    level: text("level", { enum: LOG_LEVELS }).notNull(),
    event: text("event").notNull(),
    requestId: text("request_id"),
    /** 上のカラムに無い項目 */
    fields: text("fields", { mode: "json" })
      .$type<Record<string, unknown>>()
      .notNull(),
  },
  (t) => [index("logs_ts").on(t.ts), index("logs_level_ts").on(t.level, t.ts)],
);
