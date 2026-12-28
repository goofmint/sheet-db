/**
 * D1 `cache_sheets` / `cache_rows` の操作に失敗したことを表す。
 * Drizzle のエラーはバインド値（シートの内容）を含むため、メッセージにも cause にも含めない。
 */
export class CacheStoreError extends Error {
  override readonly name = "CacheStoreError";

  constructor() {
    super("キャッシュを操作できません");
  }
}
