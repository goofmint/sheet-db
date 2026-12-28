import { env as testEnv } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { type CacheContext, replaceSheetCache } from "../cache/index.ts";
import { createDb } from "../db/index.ts";
import { cacheRows, cacheSheets } from "../db/schema.ts";
import { SheetsApiError } from "../sheets/index.ts";
import {
  findUser,
  getUser,
  USERS_SHEET,
  userWithSessionToken,
} from "./index.ts";

const db = createDb(testEnv.DB);
const FIRST = "first00001";
const SECOND = "second0001";
const TIME = "2026-12-28T00:00:00.000Z";
const ctx: CacheContext = {
  db,
  env: { CONFIG_ENCRYPTION_KEY: "" },
  // `_Users` が無いスプレッドシート
  getSheetsClient: () => ({
    getSheetValues: () => Promise.reject(new SheetsApiError("invalid_request")),
    getSpreadsheetMeta: () =>
      Promise.resolve({ timeZone: "Asia/Tokyo", sheets: [] }),
  }),
  waitUntil: vi.fn(),
};

const seed = () =>
  replaceSheetCache(
    db,
    {
      sheetName: USERS_SHEET,
      columns: [],
      metadata: {},
      rows: [FIRST, SECOND].map((objectId, i) => ({
        rowNumber: i + 3,
        objectId,
        values: {
          objectId,
          createdAt: TIME,
          updatedAt: TIME,
          username: "same",
          email: `${objectId}@example.com`,
          _password_hash: "hash",
        },
        errors: [],
      })),
      skipped: [],
      rowCount: 4,
    },
    { ttlSeconds: 1800 },
  );

beforeEach(async () => {
  await db.delete(cacheRows);
  await db.delete(cacheSheets);
});

describe("findUser", () => {
  it("指定した項目がすべて一致する行を返す", async () => {
    await seed();
    const email = `${SECOND}@example.com`;

    expect(await findUser(ctx, { username: "same" })).toMatchObject({
      objectId: FIRST,
      _password_hash: "hash",
    });
    expect(await findUser(ctx, { email })).toMatchObject({ objectId: SECOND });
    expect(await findUser(ctx, { username: "same", email })).toMatchObject({
      objectId: SECOND,
    });
    expect(await findUser(ctx, { username: "other", email })).toBeUndefined();
  });

  it("値を SQL として解釈しない", async () => {
    await seed();

    expect(await findUser(ctx, { username: "' OR 1=1 --" })).toBeUndefined();
  });

  it("シートが無ければ undefined", async () => {
    expect(await findUser(ctx, { username: "same" })).toBeUndefined();
    expect(await getUser(ctx, FIRST)).toBeUndefined();
  });
});

it("getUser は objectId で行を返す", async () => {
  await seed();

  expect(await getUser(ctx, SECOND)).toMatchObject({ objectId: SECOND });
  expect(await getUser(ctx, "missing001")).toBeUndefined();
});

it("userWithSessionToken は予約カラムを除き、トークンを付ける", () => {
  expect(
    userWithSessionToken(
      { objectId: FIRST, _password_hash: "hash", sessionToken: "sheet" },
      "token",
    ),
  ).toEqual({ objectId: FIRST, sessionToken: "token" });
});
