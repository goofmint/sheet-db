import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigError, setConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import { configs } from "../db/schema.ts";
import type { AppEnv, Bindings } from "../env.ts";
import { cacheContextFromHono } from "./context.ts";
import type { CacheContext } from "./read.ts";

const env: Bindings = {
  DB: testEnv.DB,
  SHEET_WRITER: testEnv.SHEET_WRITER,
  GOOGLE_CLIENT_ID: "dummy-client-id",
  GOOGLE_CLIENT_SECRET: "dummy-client-secret",
  CONFIG_ENCRYPTION_KEY: btoa(
    String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))),
  ),
};
const db = createDb(testEnv.DB);

/** リクエストのハンドラ内で `use` を実行する。 */
async function withContext(use: (ctx: CacheContext) => unknown) {
  const app = new Hono<AppEnv>();
  app.onError((error) => {
    throw error;
  });
  app.get("/", async (c) => {
    await use(cacheContextFromHono(c));
    return c.body(null);
  });
  const executionCtx = createExecutionContext();
  await app.request("/", {}, env, executionCtx);
  await waitOnExecutionContext(executionCtx);
}

beforeEach(async () => {
  await db.delete(configs);
});

describe("cacheContextFromHono", () => {
  it("リクエストの D1 と環境を使う", async () => {
    await setConfig(db, env, "spreadsheet_id", "dummy-spreadsheet");

    await withContext(async (ctx) => {
      expect(ctx.env).toBe(env);
      expect(await ctx.db.select().from(configs)).toHaveLength(1);
    });
  });

  it("設定から Sheets クライアントを作る", async () => {
    await setConfig(db, env, "spreadsheet_id", "dummy-spreadsheet");
    await setConfig(db, env, "google_refresh_token", "dummy-refresh-token");

    await withContext(async (ctx) => {
      expect(await ctx.getSheetsClient()).toHaveProperty("getSheetValues");
    });
  });

  it("未設定の項目は、クライアントを作るときに ConfigError になる", async () => {
    await withContext(async (ctx) => {
      await expect(ctx.getSheetsClient()).rejects.toThrow(
        new ConfigError("設定 spreadsheet_id が設定されていません"),
      );
    });

    // クライアントの作成は失敗も含めて 1 回だけなので、別のリクエストで確かめる
    await setConfig(db, env, "spreadsheet_id", "dummy-spreadsheet");
    await withContext(async (ctx) => {
      await expect(ctx.getSheetsClient()).rejects.toThrow(
        "google_refresh_token",
      );
    });
  });

  it("waitUntil の処理は応答後も続く", async () => {
    const done = vi.fn();
    await withContext((ctx) => {
      ctx.waitUntil(scheduler.wait(5).then(done));
    });

    expect(done).toHaveBeenCalledTimes(1);
  });
});
