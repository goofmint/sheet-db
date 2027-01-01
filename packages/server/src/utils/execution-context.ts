import type { Context, ExecutionContext } from "hono";
import type { AppEnv } from "../env.ts";

/** Workers 以外（テストなど）では実行コンテキストが無く、参照すると例外になる。 */
export function executionContextOf<E extends AppEnv>(
  c: Context<E>,
): ExecutionContext | undefined {
  try {
    return c.executionCtx;
  } catch {
    return undefined;
  }
}
