import {
  createExecutionContext,
  createScheduledController,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSession } from "./auth/index.ts";
import { getCachedSheet, getSheetRowsFromCache } from "./cache/index.ts";
import { setConfig } from "./config/index.ts";
import { createDb } from "./db/index.ts";
import {
  cacheRows,
  cacheSheets,
  configs,
  emailTokens,
  logs,
  sessions,
} from "./db/schema.ts";
import { createEmailToken } from "./email/index.ts";
import type { Bindings } from "./env.ts";
import { resetLogSettings } from "./log/settings.ts";
import worker from "./index.ts";
import { logsOf } from "../test/logs.ts";

const env: Bindings = {
  DB: testEnv.DB,
  SHEET_WRITER: testEnv.SHEET_WRITER,
  GOOGLE_CLIENT_ID: "dummy-client-id",
  GOOGLE_CLIENT_SECRET: "dummy-client-secret",
  CONFIG_ENCRYPTION_KEY: btoa(
    String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))),
  ),
};
const db = createDb(env.DB);
const now = () => Math.floor(Date.now() / 1000);

async function runScheduled() {
  const ctx = createExecutionContext();
  await worker.scheduled(createScheduledController(), env, ctx);
  await waitOnExecutionContext(ctx);
}

const seedSheet = (sheetName: string, expiresIn: number) =>
  db.insert(cacheSheets).values({
    sheetName,
    columns: ["objectId"],
    rowCount: 2,
    fetchedAt: now() - 1800,
    expiresAt: now() + expiresIn,
  });

/** 期限切れと期限内のセッション・メールトークンを 1 件ずつ作る。 */
async function seedTokens() {
  const past = () => new Date(Date.now() - 120_000);
  await createSession(db, {
    userObjectId: "expired001",
    ttlSeconds: 60,
    now: past,
  });
  await createSession(db, { userObjectId: "active0001", ttlSeconds: 60 });
  await createEmailToken(db, {
    userObjectId: "expired001",
    kind: "reset",
    ttlSeconds: 60,
    now: past,
  });
  await createEmailToken(db, { userObjectId: "active0001", kind: "reset" });
}

const remainingUsers = async () => ({
  sessions: (await db.select().from(sessions)).map((s) => s.userObjectId),
  emailTokens: (await db.select().from(emailTokens)).map((t) => t.userObjectId),
});

beforeEach(async () => {
  resetLogSettings();
  for (const table of [
    cacheRows,
    cacheSheets,
    configs,
    sessions,
    emailTokens,
    logs,
  ]) {
    await db.delete(table);
  }
});
afterEach(() => {
  vi.restoreAllMocks();
});

const seedLog = (event: string, daysAgo: number) =>
  db.insert(logs).values({
    ts: Date.now() - daysAgo * 86_400_000,
    level: "info",
    event,
    fields: {},
  });
const storedEvents = async () =>
  (await db.select().from(logs)).map(({ event }) => event);

describe("scheduled", () => {
  it("保持期間を過ぎたログを削除する", async () => {
    await seedLog("old", 7.1);
    await seedLog("recent", 6.9);
    await runScheduled();
    expect(await storedEvents()).toEqual(["recent"]);

    await setConfig(db, env, "log_retention_days", 1);
    resetLogSettings();
    await runScheduled();
    expect(await storedEvents()).toEqual([]);
  });

  it("保持期間の設定が不正なら、ログを消さずに失敗を保存する", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await db.insert(configs).values({
      key: "log_retention_days",
      value: "0",
      createdAt: 0,
      updatedAt: 0,
    });
    await seedLog("old", 100);

    await runScheduled();

    expect(await db.select().from(logs)).toMatchObject([
      { event: "old" },
      {
        event: "scheduled_job_failed",
        level: "error",
        requestId: null,
        fields: { job: "purge_logs", errorName: "ConfigError" },
      },
    ]);
  });

  it("期限間近のシートを更新し、期限切れのトークンを削除する", async () => {
    await setConfig(db, env, "spreadsheet_id", "dummy-spreadsheet");
    await setConfig(db, env, "google_refresh_token", "dummy-refresh-token");
    await seedSheet("Todo", 60);
    await seedSheet("Memo", 60);
    await seedSheet("Fresh", 1200);
    await seedTokens();
    const urls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = new Request(input).url;
      urls.push(url);
      return Promise.resolve(
        Response.json(
          url.startsWith("https://oauth2.googleapis.com/")
            ? { access_token: "dummy-access-token", expires_in: 3600 }
            : {
                values: [["objectId", "title"], [], ["obj0000001", "new"]],
              },
        ),
      );
    });

    await runScheduled();

    for (const name of ["Todo", "Memo"]) {
      expect((await getSheetRowsFromCache(db, name))[0]?.data.title).toBe(
        "new",
      );
      expect((await getCachedSheet(db, name))?.expiresAt).toBeGreaterThan(
        now() + 1700,
      );
    }
    // トークンは 1 回だけ取得し、期限内のシートは読まない
    expect(urls.filter((url) => url.includes("oauth2"))).toHaveLength(1);
    expect(urls).toHaveLength(3);
    expect(await remainingUsers()).toEqual({
      sessions: ["active0001"],
      emailTokens: ["active0001"],
    });
  });

  it("セットアップ前でも失敗せず、キャッシュを残す", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await seedSheet("Todo", 0);

    await runScheduled();

    expect(await getCachedSheet(db, "Todo")).toBeDefined();
    expect(logsOf(log)).toEqual([
      {
        level: "error",
        event: "cache_refresh_failed",
        sheetName: "Todo",
        errorName: "ConfigError",
        message: expect.any(String) as string,
      },
    ]);
  });

  it("先回り更新に失敗しても、期限切れのトークンを削除する", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await seedTokens();
    await db.run(sql`ALTER TABLE cache_sheets RENAME TO cache_sheets_away`);
    try {
      await runScheduled();
    } finally {
      await db.run(sql`ALTER TABLE cache_sheets_away RENAME TO cache_sheets`);
    }

    expect(await remainingUsers()).toEqual({
      sessions: ["active0001"],
      emailTokens: ["active0001"],
    });
    expect(logsOf(log)).toEqual([
      {
        level: "error",
        event: "scheduled_job_failed",
        job: "prefetch_caches",
        errorName: "CacheStoreError",
      },
    ]);
  });
});
