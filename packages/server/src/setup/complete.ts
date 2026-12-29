import { and, eq, exists, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { ConfigError } from "../config/index.ts";
import type { Db } from "../db/index.ts";
import { configs } from "../db/schema.ts";
import { hashSetupSecret } from "./token.ts";

/**
 * セットアップを完了済みにし、トークンを失効させる。
 * 途中でトークンが再発行されていたら、新しいトークンを消さないよう何もせず false を返す。
 */
export async function finishSetup(
  db: Db,
  token: string,
  now: Date = new Date(),
): Promise<boolean> {
  const seconds = Math.floor(now.getTime() / 1000);
  const issued = alias(configs, "issued");
  const isCurrent = exists(
    db
      .select({ key: issued.key })
      .from(issued)
      .where(
        and(
          eq(issued.key, "setup_token_hash"),
          eq(issued.value, await hashSetupSecret(token)),
        ),
      ),
  );
  try {
    const [completed] = await db.batch([
      db
        .insert(configs)
        .select(
          sql`select 'setup_completed_at', ${String(seconds)}, ${seconds}, ${seconds} where ${isCurrent}`,
        )
        .onConflictDoUpdate({
          target: configs.key,
          set: { value: String(seconds), updatedAt: seconds },
        })
        .returning({ key: configs.key }),
      db
        .delete(configs)
        .where(
          and(
            inArray(configs.key, [
              "setup_token_hash",
              "setup_token_expires_at",
              "setup_oauth_state_hash",
            ]),
            isCurrent,
          ),
        ),
    ]);
    return completed.length > 0;
  } catch {
    // Drizzle のエラーはバインド値をメッセージに含むため引き継がない
    throw new ConfigError("設定 setup_completed_at を保存できません");
  }
}
