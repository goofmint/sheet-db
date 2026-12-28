import type { Context } from "hono";
import type { AppEnv } from "../env.ts";
import { cacheContextFromEnv } from "./env-context.ts";
import type { CacheContext } from "./read.ts";

/** Hono のコンテキストから CacheContext を作る。`waitUntil` の処理は応答後も続く。 */
export function cacheContextFromHono<E extends AppEnv>(
  c: Context<E>,
): CacheContext {
  const env: E["Bindings"] = c.env;
  return cacheContextFromEnv(env, (promise) => {
    c.executionCtx.waitUntil(promise);
  });
}
