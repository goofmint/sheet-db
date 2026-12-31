import type { SecretName } from "@sheetdb/shared";
import type { SheetWriter } from "./do/index.ts";

/**
 * Workers Secret（設計 §8.3）。セットアップ前や使わない機能の分は未設定に
 * なりうるため、必須の値は `getSecret()` で読み出す。
 */
export type SecretBindings = Partial<Record<SecretName, string>>;

/** Worker のバインディング。wrangler.toml に追加したらここにも型を足す。 */
export interface Bindings extends SecretBindings {
  /** 設定・セッション・キャッシュを保存する D1 */
  DB: D1Database;
  /** シートへの書き込みを直列化する Durable Object。`getSheetWriter()` から使う */
  SHEET_WRITER: DurableObjectNamespace<SheetWriter>;
  /** Cloudflare Email Service の送信バインディング。無ければメールは配送されない */
  EMAIL?: SendEmail;
  /** クライアントごとのレート制限（設計 §4.6）。無ければ制限しない */
  RATE_LIMITER?: RateLimit;
}

/** Hono のジェネリクスに渡す環境型。 */
export interface AppEnv {
  Bindings: Bindings;
}
