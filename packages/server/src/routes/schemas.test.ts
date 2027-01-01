import { env as testEnv } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";
import { setConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import { configs } from "../db/schema.ts";
import type { Bindings } from "../env.ts";
import { MASTER_KEY_SECURITY } from "../middleware/master.ts";
import { createParseApi } from "../parse-api.ts";

const APP_ID = crypto.randomUUID();
const MASTER_KEY = crypto.randomUUID();
const env: Bindings = {
  DB: testEnv.DB,
  SHEET_WRITER: testEnv.SHEET_WRITER,
  APPLICATION_ID: APP_ID,
  MASTER_KEY,
  CONFIG_ENCRYPTION_KEY: btoa(
    String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))),
  ),
  GOOGLE_CLIENT_ID: "client-id",
  GOOGLE_CLIENT_SECRET: crypto.randomUUID(),
};
const db = createDb(testEnv.DB);
const app = createApp();
const master = { "X-Parse-Master-Key": MASTER_KEY };

const BASE = {
  objectId: { type: "String" },
  createdAt: { type: "Date" },
  updatedAt: { type: "Date" },
  ACL: { type: "ACL" },
};
const POST = {
  className: "Post",
  fields: { ...BASE, score: { type: "Number", required: true } },
};
const SHEETS: Record<string, string[][]> = {
  Post: [
    ["objectId", "_public_read", "score"],
    ["", "", '{"type":"number","required":true}'],
  ],
  _Users: [["objectId"]],
  _Files: [["objectId"]],
};

/** Google のトークンと Sheets API の応答をまねる。 */
function google(input: RequestInfo | URL): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname === "oauth2.googleapis.com") {
    return Promise.resolve(
      Response.json({ access_token: "dummy-token", expires_in: 3600 }),
    );
  }
  if (url.pathname.endsWith("/values:batchGet")) {
    const valueRanges = url.searchParams
      .getAll("ranges")
      .map((range) => ({ values: SHEETS[range.split("'")[1] ?? ""] }));
    return Promise.resolve(Response.json({ valueRanges }));
  }
  return Promise.resolve(
    Response.json({
      properties: { timeZone: "UTC" },
      sheets: Object.keys(SHEETS).map((title, sheetId) => ({
        properties: {
          sheetId,
          title,
          gridProperties: { rowCount: 10, columnCount: 10 },
        },
      })),
    }),
  );
}

async function send(
  path: string,
  headers: Record<string, string> = master,
  method = "GET",
) {
  const res = await app.request(
    `/parse${path}`,
    { method, headers: { "X-Parse-Application-Id": APP_ID, ...headers } },
    env,
  );
  return { status: res.status, body: await res.json() };
}

const logged = vi.spyOn(console, "error");
beforeEach(async () => {
  logged.mockImplementation(() => {});
  vi.spyOn(globalThis, "fetch").mockImplementation(google);
  await db.delete(configs);
  await setConfig(db, env, "spreadsheet_id", "dummy-sheet");
  await setConfig(db, env, "google_refresh_token", "dummy-refresh");
});
afterEach(() => {
  vi.mocked(fetch).mockRestore();
  logged.mockReset();
});

describe("GET /schemas", () => {
  it("公開するクラスのスキーマを results で返す", async () => {
    expect(await send("/schemas")).toEqual({
      status: 200,
      body: { results: [POST, { className: "_User", fields: BASE }] },
    });
  });

  it("SDK の Parse.Schema.all() が呼ぶ、末尾に / の付いたパスでも同じ結果を返す", async () => {
    expect(await send("/schemas/")).toEqual(await send("/schemas"));
    expect(await send("/schemas/", {})).toMatchObject({
      status: 403,
      body: { code: 119 },
    });
  });

  it("スプレッドシートが未設定なら、詳細を出さずに内部エラーにする", async () => {
    await db.delete(configs);
    expect(await send("/schemas")).toEqual({
      status: 500,
      body: { code: 1, error: "Internal server error." },
    });
  });
});

describe("GET /schemas/:className", () => {
  it("スキーマを返す", async () => {
    expect(await send("/schemas/Post")).toEqual({ status: 200, body: POST });
  });

  it.each([
    ["Missing", 404, 101],
    ["_Files", 400, 103],
  ])("%s は %i / %i", async (className, status, code) => {
    expect(await send(`/schemas/${className}`)).toMatchObject({
      status,
      body: { code },
    });
  });
});

describe("マスターキー", () => {
  it.each([
    ["GET", "/schemas"],
    ["GET", "/schemas/Post"],
    ["GET", "/schemas/_Files"],
    ["PUT", "/schemas/Post"],
  ])("%s %s は、無ければシートを読まずに 403 / 119", async (method, path) => {
    expect(await send(path, {}, method)).toEqual({
      status: 403,
      body: { code: 119, error: "master key required" },
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("OpenAPI で必須と示す", () => {
    const { paths } = createParseApi().getOpenAPI31Document({
      openapi: "3.1.0",
      info: { title: "test", version: "0" },
    });
    const security = [{ [MASTER_KEY_SECURITY]: [] }];
    expect(paths?.["/schemas"]?.get?.security).toEqual(security);
    for (const method of ["get", "post", "put", "delete"] as const) {
      expect(paths?.["/schemas/{className}"]?.[method]?.security).toEqual(
        security,
      );
    }
  });
});

it.each(["POST", "PUT", "DELETE"])(
  "%s /schemas/:className は未対応の 119",
  async (method) => {
    expect(await send("/schemas/Post", master, method)).toEqual({
      status: 400,
      body: { code: 119, error: "Schema modification is not supported." },
    });
  },
);
