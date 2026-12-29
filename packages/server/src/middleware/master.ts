import type { Context } from "hono";
import { operationForbidden } from "../errors/index.ts";
import type { ParseEnv } from "./parse.ts";

/**
 * マスターキーの OpenAPI セキュリティスキーム名。マスターキー必須のルートは
 * `createRoute()` に `security: [{ [MASTER_KEY_SECURITY]: [] }]` を指定する。
 */
export const MASTER_KEY_SECURITY = "masterKey";

/** マスターキーを必須とする。付いていなければ 119（HTTP 403）。 */
export function requireMaster(c: Context<ParseEnv>): void {
  if (!c.var.parse.isMaster) {
    throw operationForbidden("master key required", 403);
  }
}
