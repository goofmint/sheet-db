import { drizzle } from "drizzle-orm/d1";
import * as schema from "./schema.ts";

/** D1 バインディングからスキーマ付きの Drizzle クライアントを作る。 */
export function createDb(d1: D1Database) {
  return drizzle(d1, { schema });
}

export type Db = ReturnType<typeof createDb>;
