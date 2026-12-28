import type { SecretName } from "@sheetdb/shared";

/**
 * Workers Secret（設計 §8.3）。セットアップ前や使わない機能の分は未設定に
 * なりうるため、必須の値は `getSecret()` で読み出す。
 */
export type SecretBindings = Partial<Record<SecretName, string>>;

/** Worker のバインディング。wrangler.toml に追加したらここにも型を足す。 */
export interface Bindings extends SecretBindings {
  /** 設定・セッション・キャッシュを保存する D1 */
  DB: D1Database;
}

/** Hono のジェネリクスに渡す環境型。 */
export interface AppEnv {
  Bindings: Bindings;
}
