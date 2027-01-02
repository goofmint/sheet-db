import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";
import { createDb } from "../db/index.ts";
import { logs } from "../db/schema.ts";
import type { Bindings } from "../env.ts";
import { resetLogPurge } from "../log/store.ts";
import { createParseApi } from "../parse-api.ts";

const APP_ID = "dummy-app-id";
const MASTER_KEY = "dummy-master-key";
const env: Bindings = {
  DB: testEnv.DB,
  SHEET_WRITER: testEnv.SHEET_WRITER,
  APPLICATION_ID: APP_ID,
  MASTER_KEY,
};
const db = createDb(env.DB);

const parseApi = createParseApi();
parseApi.get("/fail", () => {
  throw new Error("dummy-detail");
});
const app = createApp({ parseApi });

/** 応答を受け取ってから、`waitUntil` の処理が終わるまで待つ。 */
async function request(path: string, init?: RequestInit, bindings = env) {
  const ctx = createExecutionContext();
  const res = await app.request(
    `/parse${path}`,
    {
      ...init,
      headers: {
        "X-Parse-Application-Id": APP_ID,
        "X-Parse-Master-Key": MASTER_KEY,
        ...(init?.headers as Record<string, string> | undefined),
      },
    },
    bindings,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}
const read = async (query = "") => {
  const res = await request(`/scriptlog${query}`);
  expect(res.status).toBe(200);
  return res.json<Record<string, unknown>[]>();
};

const at = (day: number) => Date.UTC(2027, 0, day);
const seed = () =>
  db.insert(logs).values([
    { ts: at(1), level: "debug", event: "e1", fields: {} },
    { ts: at(2), level: "warn", event: "e2", fields: {} },
    {
      ts: at(3),
      level: "error",
      event: "e3",
      requestId: "req-3",
      fields: { status: 403, message: "detail", timestamp: "x" },
    },
    { ts: at(4), level: "info", event: "e4", fields: {} },
  ]);
const events = async (query: string) =>
  (await read(query)).map(({ message }) => message);

beforeEach(async () => {
  await db.delete(logs);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("GET /scriptlog", () => {
  it("API のエラーのログを D1 から返す", async () => {
    vi.spyOn(console, "error").mockReturnValue();
    const failed = await request("/fail", { headers: { "cf-ray": "ray-1" } });
    expect(failed.status).toBe(500);

    expect(await read()).toEqual([
      {
        timestamp: expect.stringMatching(/^\d{4}-.*Z$/) as string,
        level: "error",
        message: "internal_error",
        requestId: "ray-1",
        errorName: "Error",
      },
    ]);
  });

  it("既定では全レベルを新しい順に返し、例外のメッセージは別名にする", async () => {
    await seed();
    const all = await read();

    expect(all.map(({ message }) => message)).toEqual(["e4", "e3", "e2", "e1"]);
    expect(all[1]).toEqual({
      timestamp: "2027-01-03T00:00:00.000Z",
      level: "error",
      message: "e3",
      requestId: "req-3",
      status: 403,
      errorMessage: "detail",
    });
    expect(all[0]).not.toHaveProperty("requestId");
  });

  it.each([
    ["?level=info&size=2", ["e4", "e3"]],
    ["?level=error", ["e3", "e2"]],
    ["?order=asc", ["e1", "e2", "e3", "e4"]],
    ["?from=2027-01-03T00:00:00Z", ["e4", "e3"]],
    ["?until=2027-01-02T09:00:00%2B09:00", ["e2", "e1"]],
    // Parse Dashboard が送る形式。未知の項目は無視する
    ["?level=info&n=1&startDate=0", ["e4"]],
    ["?size=3&n=1", ["e4"]],
  ])("%s で絞る", async (query, expected) => {
    await seed();
    expect(await events(query)).toEqual(expected);
  });

  it("SDK の形式（POST + _method）でも読める", async () => {
    await seed();
    const res = await app.request(
      "/parse/scriptlog",
      {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: JSON.stringify({
          _method: "GET",
          _ApplicationId: APP_ID,
          _MasterKey: MASTER_KEY,
          level: "error",
          size: 1,
        }),
      },
      env,
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject([{ message: "e3" }]);
  });

  it.each([
    "level=warn",
    "size=0",
    "size=1001",
    "size=1.5",
    "size=",
    "n=x",
    "from=yesterday",
    "from=2027-01-02T00:00:00",
    "until=2027-13-01T00:00:00Z",
    "order=up",
  ])("不正なクエリ %s は 107", async (query) => {
    const res = await request(`/scriptlog?${query}`);

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 107 });
  });

  it("マスターキーが無ければ、クエリを検証する前に 119", async () => {
    const res = await app.request(
      "/parse/scriptlog?size=0",
      { headers: { "X-Parse-Application-Id": APP_ID } },
      env,
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 119 });
  });
});

it("ログを D1 に保存できなくても、API の応答は変わらない", async () => {
  const error = vi.spyOn(console, "error").mockReturnValue();
  const expected = await (await request("/fail")).json();
  error.mockClear();
  await db.delete(logs);

  const broken = {
    prepare: () => {
      throw new Error("down");
    },
  } as unknown as D1Database;
  const res = await request("/fail", {}, { ...env, DB: broken });

  expect(res.status).toBe(500);
  expect(await res.json()).toEqual(expected);
  const lines = error.mock.calls.map(
    ([line]) => JSON.parse(String(line)) as { event: string },
  );
  // 失敗したことのログは、保存しようとしない
  expect(lines.map(({ event }) => event)).toEqual([
    "internal_error",
    "log_write_failed",
  ]);
  expect(await read()).toEqual([]);
});

it("古いログを削除できなくても、API の応答とログの保存は変わらない", async () => {
  const error = vi.spyOn(console, "error").mockReturnValue();
  const expected = await (await request("/fail")).json();
  error.mockClear();
  await db.delete(logs);
  resetLogPurge();

  const broken = {
    prepare: (query: string) => {
      if (/^delete/i.test(query)) throw new Error("down");
      return env.DB.prepare(query);
    },
    batch: (statements: D1PreparedStatement[]) => env.DB.batch(statements),
  } as unknown as D1Database;
  const res = await request("/fail", {}, { ...env, DB: broken });

  expect(res.status).toBe(500);
  expect(await res.json()).toEqual(expected);
  const lines = error.mock.calls.map(
    ([line]) => JSON.parse(String(line)) as { event: string },
  );
  expect(lines.map(({ event }) => event)).toEqual([
    "internal_error",
    "log_purge_failed",
  ]);
  expect(await read()).toMatchObject([{ message: "internal_error" }]);
});
