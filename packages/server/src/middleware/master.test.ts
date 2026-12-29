import { env as testEnv } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";
import type { Bindings } from "../env.ts";
import { createParseApi } from "../parse-api.ts";
import { MASTER_KEY_SECURITY, requireMaster } from "./master.ts";

const APP_ID = crypto.randomUUID();
const MASTER_KEY = crypto.randomUUID();
const env: Bindings = {
  DB: testEnv.DB,
  SHEET_WRITER: testEnv.SHEET_WRITER,
  APPLICATION_ID: APP_ID,
  MASTER_KEY,
};
const withoutSecret: Bindings = {
  DB: testEnv.DB,
  SHEET_WRITER: testEnv.SHEET_WRITER,
  APPLICATION_ID: APP_ID,
};

const UNAUTHORIZED = {
  status: 403,
  body: { code: 119, error: "unauthorized" },
};
const INTERNAL_ERROR = {
  status: 500,
  body: { code: 1, error: "Internal server error." },
};

const api = createParseApi();
api.on(["GET", "POST"], "/optional", (c) =>
  c.json({ isMaster: c.var.parse.isMaster }),
);
api.on(["GET", "POST"], "/required", (c) => {
  requireMaster(c);
  return c.json({ isMaster: c.var.parse.isMaster });
});
const app = createApp({ parseApi: api });

/** キーの送り方。JavaScript SDK は本文の `_MasterKey` で送る。 */
const transports = {
  ヘッダー: (key?: string): RequestInit => ({
    headers: {
      "X-Parse-Application-Id": APP_ID,
      ...(key !== undefined && { "X-Parse-Master-Key": key }),
    },
  }),
  本文: (key?: string): RequestInit => ({
    method: "POST",
    headers: { "Content-Type": "text/plain" },
    body: JSON.stringify({ _ApplicationId: APP_ID, _MasterKey: key }),
  }),
};

async function send(path: string, init: RequestInit, bindings = env) {
  const res = await app.request(`/parse${path}`, init, bindings);
  return { status: res.status, body: await res.json() };
}

const logged = vi.spyOn(console, "error");
beforeEach(() => {
  logged.mockImplementation(() => {});
});
afterEach(() => {
  logged.mockReset();
});

describe.each(Object.entries(transports))("%sのマスターキー", (_, init) => {
  it.each(["/optional", "/required"])("一致すれば %s を通す", async (path) => {
    expect(await send(path, init(MASTER_KEY))).toEqual({
      status: 200,
      body: { isMaster: true },
    });
  });

  it.each([
    ["同じ長さ", crypto.randomUUID()],
    ["異なる長さ", MASTER_KEY.slice(1)],
    ["末尾に余分な文字", `${MASTER_KEY}A`],
  ])("不一致（%s）は、必須でないルートでも 403 / 119", async (_, key) => {
    expect(await send("/optional", init(key))).toEqual(UNAUTHORIZED);
  });

  it.each([
    ["欠落", undefined],
    ["空", ""],
  ])("%s ならマスターキーなしとして扱う", async (_, key) => {
    expect(await send("/optional", init(key))).toEqual({
      status: 200,
      body: { isMaster: false },
    });
    expect(await send("/required", init(key))).toEqual({
      status: 403,
      body: { code: 119, error: "master key required" },
    });
  });

  it.each([
    ["未設定", withoutSecret],
    ["空", { ...withoutSecret, MASTER_KEY: "" }],
  ])("Secret が%sなら内部エラーにする", async (_, bindings) => {
    expect(await send("/optional", init(MASTER_KEY), bindings)).toEqual(
      INTERNAL_ERROR,
    );
    // 原因は Secret 名だけをログに残し、送られてきたキーは出さない
    const output = JSON.stringify(logged.mock.calls);
    expect(output).toContain("ConfigError: Workers Secret MASTER_KEY");
    expect(output).not.toContain(MASTER_KEY);
  });
});

it("Secret が未設定でも、マスターキーなしのリクエストは通す", async () => {
  expect(await send("/optional", transports.ヘッダー(), withoutSecret)).toEqual(
    { status: 200, body: { isMaster: false } },
  );
});

it("OpenAPI にセキュリティスキームを登録する", () => {
  const document = createParseApi().getOpenAPI31Document({
    openapi: "3.1.0",
    info: { title: "test", version: "0" },
  });
  expect(document.components?.securitySchemes).toMatchObject({
    [MASTER_KEY_SECURITY]: {
      type: "apiKey",
      in: "header",
      name: "X-Parse-Master-Key",
    },
  });
});
