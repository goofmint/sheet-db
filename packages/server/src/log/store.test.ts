import { AsyncLocalStorage } from "node:async_hooks";
import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { asc, sql } from "drizzle-orm";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from "vitest";
import { createDb } from "../db/index.ts";
import { configs, logs } from "../db/schema.ts";
import { log, logError } from "./index.ts";
import { resetLogSettings } from "./settings.ts";
import {
  listLogs,
  PURGE_INTERVAL_MS,
  PURGE_MAX_ROWS,
  purgeOldLogs,
  resetLogPurge,
  withStoredLogs,
} from "./store.ts";

const db = createDb(env.DB);
const stored = () => db.select().from(logs).orderBy(asc(logs.id));

let error: MockInstance<typeof console.error>;
beforeEach(async () => {
  for (const method of ["log", "warn"] as const) {
    vi.spyOn(console, method).mockReturnValue();
  }
  error = vi.spyOn(console, "error").mockReturnValue();
  await db.delete(logs);
  await db.delete(configs);
  resetLogSettings();
  resetLogPurge();
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** `waitUntil` に渡された処理を記録し、後からまとめて待てるようにする。 */
function target(d1: D1Database = env.DB) {
  const pending: Promise<unknown>[] = [];
  const waitUntil = vi.fn((promise: Promise<unknown>) => {
    pending.push(promise);
  });
  return { env: { DB: d1 }, waitUntil, settle: () => Promise.all(pending) };
}

describe("withStoredLogs", () => {
  it("出力したログを、マスクした内容で D1 に保存する", async () => {
    const t = target();
    await withStoredLogs({ requestId: "req-1", level: "info" }, t, async () => {
      log("debug", "internal_error");
      log("warn", "cache_refresh_failed", {
        sheetName: "Todo",
        sessionToken: "dummy-secret",
        url: "https://example.com/p?code=dummy-secret",
        nested: { masterKey: "dummy-secret" },
        level: "x",
        ts: "x",
      });
      logError("internal_error", new Error("dummy-secret"));
      await Promise.resolve();
    });
    await t.settle();

    const rows = await stored();
    expect(rows).toEqual([
      {
        id: expect.any(Number) as number,
        ts: expect.any(Number) as number,
        level: "warn",
        event: "cache_refresh_failed",
        requestId: "req-1",
        fields: {
          sheetName: "Todo",
          sessionToken: "[REDACTED]",
          url: "https://example.com/p",
          nested: { masterKey: "[REDACTED]" },
        },
      },
      {
        id: expect.any(Number) as number,
        ts: expect.any(Number) as number,
        level: "error",
        event: "internal_error",
        requestId: "req-1",
        fields: { errorName: "Error" },
      },
    ]);
    // console の行と同じ日時になる
    const line = JSON.parse(String(error.mock.calls[0]?.[0])) as { ts: string };
    expect(rows[1]?.ts).toBe(Date.parse(line.ts));
    expect(JSON.stringify(rows)).not.toContain("dummy-secret");
  });

  it("処理が終わるまで保存せず、1 回の batch にまとめる", async () => {
    const batch = vi.fn((statements: D1PreparedStatement[]) =>
      env.DB.batch(statements),
    );
    const t = target({
      prepare: (query: string) => env.DB.prepare(query),
      batch,
    } as unknown as D1Database);
    await withStoredLogs({ level: "info" }, t, async () => {
      // 1 文に入る件数を超えても、バインド変数の上限に当たらない
      for (let i = 0; i < 45; i++) log("info", "internal_error", { i });
      await Promise.resolve();
      expect(t.waitUntil).not.toHaveBeenCalled();
    });
    await t.settle();

    expect(t.waitUntil).toHaveBeenCalledOnce();
    expect(batch).toHaveBeenCalledOnce();
    const rows = await stored();
    expect(rows.map(({ fields }) => fields.i)).toEqual([...Array(45).keys()]);
    expect(rows[0]?.requestId).toBeNull();
  });

  it("応答後の処理で出たログも保存する", async () => {
    const t = target();
    let finish = () => {};
    const gate = new Promise<void>((resolve) => (finish = resolve));
    let late: Promise<void> | undefined;
    await withStoredLogs({ level: "info" }, t, async () => {
      late = gate.then(() => {
        log("info", "email_send_failed");
      });
      await Promise.resolve();
    });
    expect(t.waitUntil).not.toHaveBeenCalled();

    finish();
    await late;
    await t.settle();
    expect(await stored()).toMatchObject([{ event: "email_send_failed" }]);
  });

  it("処理が失敗しても、それまでのログを保存して例外を伝える", async () => {
    const t = target();
    await expect(
      withStoredLogs({ level: "info" }, t, () => {
        log("info", "internal_error");
        return Promise.reject(new Error("dummy"));
      }),
    ).rejects.toThrow("dummy");
    await t.settle();

    expect(await stored()).toHaveLength(1);
  });

  it("保存の失敗は console.error にだけ出し、後のログの保存は続ける", async () => {
    let down = true;
    const t = target({
      prepare: (query: string) => {
        if (down) throw new TypeError("dummy-detail");
        return env.DB.prepare(query);
      },
      batch: (statements: D1PreparedStatement[]) => env.DB.batch(statements),
    } as unknown as D1Database);
    let logLater = () => {};
    const result = await withStoredLogs({ level: "info" }, t, () => {
      logLater = AsyncLocalStorage.bind(() => {
        log("info", "email_send_failed");
      });
      log("info", "internal_error", { className: "dummy-detail" });
      return Promise.resolve("ok");
    });
    await t.settle();

    expect(result).toBe("ok");
    const lines = error.mock.calls.map(([line]) => String(line));
    expect(lines.map((line) => JSON.parse(line) as unknown)).toMatchObject([
      { level: "error", event: "log_write_failed", count: 1 },
      { level: "error", event: "log_purge_failed" },
    ]);
    expect(lines.join()).not.toContain("dummy-detail");

    down = false;
    logLater();
    await t.settle();
    expect(await stored()).toMatchObject([{ event: "email_send_failed" }]);
  });

  it("保存先が無ければ console にだけ出す", async () => {
    await withStoredLogs({ level: "info" }, undefined, async () => {
      log("error", "internal_error");
      await Promise.resolve();
    });

    expect(error).toHaveBeenCalledOnce();
    expect(await stored()).toEqual([]);
  });

  it("実行コンテキストの waitUntil で保存を終える", async () => {
    const ctx = createExecutionContext();
    await withStoredLogs(
      { level: "info" },
      {
        env,
        waitUntil: (promise) => {
          ctx.waitUntil(promise);
        },
      },
      async () => {
        log("info", "internal_error");
        await Promise.resolve();
      },
    );
    await waitOnExecutionContext(ctx);

    expect(await stored()).toHaveLength(1);
  });
});

const row = (ts: number, level: "info" | "warn" | "error" = "info") => ({
  ts,
  level,
  event: "internal_error",
  fields: {},
});

describe("保存に合わせた古いログの削除", () => {
  const DAY = 86_400_000;
  const START = Date.UTC(2027, 0, 1);
  const storedTs = async () => (await stored()).map(({ ts }) => ts);
  /** ログを 1 件保存し、D1 に送った DELETE 文の数と処理の結果を返す。 */
  async function writeLog(DB: D1Database = env.DB) {
    const prepare = vi.fn((query: string) => DB.prepare(query));
    const t = target({
      prepare,
      batch: (statements: D1PreparedStatement[]) => env.DB.batch(statements),
    } as unknown as D1Database);
    const result = await withStoredLogs({ level: "info" }, t, () => {
      log("info", "internal_error");
      return Promise.resolve("ok");
    });
    await t.settle();
    const deletes = prepare.mock.calls.filter(([q]) => /^delete/i.test(q));
    return { result, deletes: deletes.length };
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: START });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("保持期間を過ぎた行を、次の保存のときに削除する", async () => {
    await writeLog();
    expect(await storedTs()).toEqual([START]);

    const later = START + 7 * DAY + 1;
    vi.setSystemTime(later);
    await writeLog();
    expect(await storedTs()).toEqual([later]);
  });

  it("前回の削除から 60 分たつまでは、削除のクエリを送らない", async () => {
    expect((await writeLog()).deletes).toBe(1);

    vi.setSystemTime(START + PURGE_INTERVAL_MS - 1);
    expect((await writeLog()).deletes).toBe(0);

    vi.setSystemTime(START + PURGE_INTERVAL_MS);
    expect((await writeLog()).deletes).toBe(1);
  });

  it("削除に失敗しても結果と保存に影響せず、次の間隔まで繰り返さない", async () => {
    const broken = {
      prepare: (query: string) => {
        if (/^delete/i.test(query)) throw new TypeError("dummy-detail");
        return env.DB.prepare(query);
      },
    } as unknown as D1Database;

    expect((await writeLog(broken)).result).toBe("ok");
    expect((await writeLog(broken)).deletes).toBe(0);

    expect(await stored()).toHaveLength(2);
    expect(error).toHaveBeenCalledOnce();
    expect(JSON.parse(String(error.mock.calls[0]?.[0]))).toEqual({
      level: "error",
      event: "log_purge_failed",
      ts: new Date(START).toISOString(),
      errorName: "TypeError",
    });
  });

  it("保持期間の設定が不正なら、何も削除しない", async () => {
    await db.insert(configs).values({
      key: "log_retention_days",
      value: "0",
      createdAt: 0,
      updatedAt: 0,
    });
    await db.insert(logs).values(row(0));

    expect((await writeLog()).deletes).toBe(0);
    expect(await storedTs()).toEqual([0, START]);
    expect(JSON.parse(String(error.mock.calls[0]?.[0]))).toMatchObject({
      event: "log_purge_failed",
      errorName: "ConfigError",
    });
  });
});

describe("listLogs", () => {
  it("レベルと期間で絞り、日時と保存の順に並べる", async () => {
    await db
      .insert(logs)
      .values([row(1), row(3, "warn"), row(2, "error"), row(3)]);
    const list = async (query: Partial<Parameters<typeof listLogs>[1]>) =>
      (await listLogs(db, { order: "asc", limit: 10, ...query })).map(
        ({ ts, level }) => `${String(ts)}:${level}`,
      );

    expect(await list({})).toEqual(["1:info", "2:error", "3:warn", "3:info"]);
    expect(await list({ order: "desc", limit: 2 })).toEqual([
      "3:info",
      "3:warn",
    ]);
    expect(await list({ levels: ["warn", "error"] })).toEqual([
      "2:error",
      "3:warn",
    ]);
    expect(await list({ from: 2, until: 2 })).toEqual(["2:error"]);
  });
});

describe("purgeOldLogs", () => {
  it("保持期間を過ぎた行だけを削除する", async () => {
    const day = 86_400_000;
    const now = 100 * day;
    await db
      .insert(logs)
      .values([row(now - 7 * day - 1), row(now - 7 * day), row(now)]);

    expect(await purgeOldLogs(db, 7, now)).toBe(1);
    expect((await stored()).map(({ ts }) => ts)).toEqual([now - 7 * day, now]);
  });
  it("1 回に削除する行数を制限し、古い順に消す", async () => {
    await db.run(sql`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${PURGE_MAX_ROWS + 2})
      INSERT INTO logs (ts, level, event, fields)
      SELECT ${PURGE_MAX_ROWS + 3} - i, 'info', 'internal_error', '{}' FROM n`);
    const now = 100 * 86_400_000;

    expect(await purgeOldLogs(db, 7, now)).toBe(PURGE_MAX_ROWS);
    expect((await stored()).map(({ ts }) => ts)).toEqual([
      PURGE_MAX_ROWS + 2,
      PURGE_MAX_ROWS + 1,
    ]);
    expect(await purgeOldLogs(db, 7, now)).toBe(2);
  });
});
