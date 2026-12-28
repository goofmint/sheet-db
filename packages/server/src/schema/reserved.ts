import type { ColumnMetadata, ReservedColumn } from "@sheetdb/shared";

/** 予約カラムの固定メタデータ（設計 §2.1.1）。シート上の 2 行目の内容より優先する。 */
export const RESERVED_COLUMN_METADATA = {
  objectId: { type: "string", required: true, unique: true },
  createdAt: { type: "date" },
  updatedAt: { type: "date" },
  _public_read: { type: "boolean", default: false },
  _public_update: { type: "boolean", default: false },
  _public_delete: { type: "boolean", default: false },
  _users_read: { type: "array", default: [] },
  _users_update: { type: "array", default: [] },
  _users_delete: { type: "array", default: [] },
  _groups_read: { type: "array", default: [] },
  _groups_update: { type: "array", default: [] },
  _groups_delete: { type: "array", default: [] },
} as const satisfies Record<ReservedColumn, ColumnMetadata>;
