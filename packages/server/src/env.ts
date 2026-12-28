/** Worker のバインディング。wrangler.toml に追加したらここにも型を足す。 */
export interface Bindings {
  /** 設定・セッション・キャッシュを保存する D1 */
  DB: D1Database;
}

/** Hono のジェネリクスに渡す環境型。 */
export interface AppEnv {
  Bindings: Bindings;
}
