/** Worker のバインディング。wrangler.toml に追加したらここにも型を足す。 */
export type Bindings = Record<never, never>;

/** Hono のジェネリクスに渡す環境型。 */
export interface AppEnv {
  Bindings: Bindings;
}
