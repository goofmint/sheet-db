import type { LogLevel } from "@sheetdb/shared";
import { and, asc, desc, gte, inArray, lt, lte } from "drizzle-orm";
import { createDb, type Db } from "../db/index.ts";
import { logs } from "../db/schema.ts";
import { type LogContext, type LogEntry, withLogContext } from "./context.ts";
import { describeError } from "./describe-error.ts";

/** D1 のバインド変数は 1 文あたり 100 個まで。1 行に 5 個使う。 */
const ROWS_PER_INSERT = 20;
const DAY_MS = 86_400_000;

/** ログの保存に使う、処理ごとの環境。 */
export interface LogStoreTarget {
  d1: D1Database;
  waitUntil: (promise: Promise<unknown>) => void;
}

/** まとめて保存する。失敗しても例外は投げず、ログを失うだけにする。 */
async function writeLogs(
  d1: D1Database,
  entries: readonly LogEntry[],
): Promise<void> {
  try {
    const db = createDb(d1);
    const insert = (start: number) =>
      db.insert(logs).values(entries.slice(start, start + ROWS_PER_INSERT));
    const rest = [];
    for (let i = ROWS_PER_INSERT; i < entries.length; i += ROWS_PER_INSERT) {
      rest.push(insert(i));
    }
    await db.batch([insert(0), ...rest]);
  } catch (error) {
    // ロガーを通すと、失敗したログの保存がまた失敗して繰り返す
    console.error(
      JSON.stringify({
        level: "error",
        event: "log_write_failed",
        ts: new Date().toISOString(),
        errorName: describeError(error).errorName,
        count: entries.length,
      }),
    );
  }
}

/** 1 つの処理で出たログをため、処理が終わってから `waitUntil` で保存する。 */
class LogBuffer {
  readonly #target: LogStoreTarget;
  #entries: LogEntry[] = [];
  #released = false;
  #writing = false;

  constructor(target: LogStoreTarget) {
    this.#target = target;
  }

  add(entry: LogEntry): void {
    this.#entries.push(entry);
    this.#schedule();
  }

  /** 保存を始める。この後に追加されたログ（応答後の処理のもの）も保存する。 */
  release(): void {
    this.#released = true;
    this.#schedule();
  }

  #schedule(): void {
    if (!this.#released || this.#writing || this.#entries.length === 0) return;
    this.#writing = true;
    this.#target.waitUntil(this.#drain());
  }

  async #drain(): Promise<void> {
    // 保存している間に増えた分は、次の 1 回にまとめる
    while (this.#entries.length > 0) {
      const entries = this.#entries;
      this.#entries = [];
      await writeLogs(this.#target.d1, entries);
    }
    this.#writing = false;
  }
}

/**
 * `run` と、そこから始めた非同期処理のログを、`run` が終わった後に D1 へ保存する
 * （設計 §10.5）。`target` が無ければ `console` への出力だけになる。
 */
export async function withStoredLogs<T>(
  context: LogContext,
  target: LogStoreTarget | undefined,
  run: () => Promise<T>,
): Promise<T> {
  if (!target) return withLogContext(context, run);
  const buffer = new LogBuffer(target);
  try {
    return await withLogContext(context, run, (entry) => {
      buffer.add(entry);
    });
  } finally {
    buffer.release();
  }
}

export interface LogQuery {
  /** 対象のレベル。省略するとすべて。 */
  levels?: LogLevel[] | undefined;
  /** この日時以降（Unix ミリ秒） */
  from?: number | undefined;
  /** この日時以前（Unix ミリ秒） */
  until?: number | undefined;
  order: "asc" | "desc";
  limit: number;
}

/** 保存したログを日時の順に返す。同じ日時なら保存した順とし、`desc` ではどちらも逆にする。 */
export function listLogs(
  db: Db,
  { levels, from, until, order, limit }: LogQuery,
) {
  const by = order === "asc" ? asc : desc;
  return db
    .select()
    .from(logs)
    .where(
      and(
        levels && inArray(logs.level, levels),
        from === undefined ? undefined : gte(logs.ts, from),
        until === undefined ? undefined : lte(logs.ts, until),
      ),
    )
    .orderBy(by(logs.ts), by(logs.id))
    .limit(limit);
}

/** 保持期間（日）を過ぎたログを削除し、削除した件数を返す。 */
export async function purgeOldLogs(
  db: Db,
  retentionDays: number,
  now: number = Date.now(),
): Promise<number> {
  const { meta } = await db
    .delete(logs)
    .where(lt(logs.ts, now - retentionDays * DAY_MS));
  return meta.changes;
}
