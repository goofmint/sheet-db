import type { Context } from "hono";
import { operationForbidden } from "../errors/index.ts";
import type { ParseEnv } from "./parse.ts";

/** マスターキーを必須とする。付いていなければ 119（HTTP 403）。 */
export function requireMaster(c: Context<ParseEnv>): void {
  if (!c.var.parse.isMaster) {
    throw operationForbidden("master key required", 403);
  }
}
