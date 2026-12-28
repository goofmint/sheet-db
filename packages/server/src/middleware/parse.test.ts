import { createRoute, z } from "@hono/zod-openapi";
import { env as testEnv } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, type AppOptions } from "../app.ts";
import { setConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import type { Bindings } from "../env.ts";
import { createParseApi } from "../parse-api.ts";
import { MAX_TRANSPORT_BYTES } from "./body-transport.ts";
import type { ParseContext } from "./parse.ts";

const APP_ID = crypto.randomUUID();
const REST_KEY = crypto.randomUUID();
const MASTER_KEY = crypto.randomUUID();
const SESSION = `r:${crypto.randomUUID()}`;

const env: Bindings = {
  DB: testEnv.DB,
  SHEET_WRITER: testEnv.SHEET_WRITER,
  APPLICATION_ID: APP_ID,
  REST_API_KEY: REST_KEY,
  MASTER_KEY,
};
const UNAUTHORIZED = { code: 119, error: "unauthorized" };

interface Echo {
  route: string;
  parse: ParseContext;
  query: Record<string, string | undefined>;
  contentType: string | null;
  body: string;
}

/** 受け取ったリクエストをそのまま返すルートを持つアプリ。 */
function echoApp(options: AppOptions = {}) {
  const api = createParseApi();
  for (const method of ["GET", "POST", "PUT", "DELETE"]) {
    api.on(method, "/echo", async (c) =>
      c.json({
        route: method,
        parse: c.var.parse,
        query: c.req.query(),
        contentType: c.req.header("content-type") ?? null,
        body: await c.req.text(),
      } satisfies Echo),
    );
  }
  api.openapi(
    createRoute({
      method: "put",
      path: "/validated",
      request: {
        body: {
          required: true,
          content: {
            "application/json": {
              schema: z.strictObject({ score: z.number() }),
            },
          },
        },
      },
      responses: { 200: { description: "ok" } },
    }),
    (c) => c.json(c.req.valid("json")),
  );
  return createApp({ parseApi: api, ...options });
}

async function send(
  init: RequestInit = {},
  { path = "/parse/echo", bindings = env } = {},
) {
  const res = await echoApp().request(path, init, bindings);
  const text = await res.text();
  return { res, text, json: JSON.parse(text) as Echo };
}

const withHeaders = (headers: Record<string, string> = {}) => ({
  headers: { "X-Parse-Application-Id": APP_ID, ...headers },
});

/** JS SDK と同じく、認証情報を含む JSON を text/plain で POST する。 */
const sdkPost = (
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "text/plain", ...headers },
  body: JSON.stringify({ _ApplicationId: APP_ID, ...body }),
});

const logged = vi.spyOn(console, "error");
beforeEach(() => {
  logged.mockImplementation(() => {});
});
afterEach(async () => {
  logged.mockReset();
  await testEnv.DB.exec("DELETE FROM configs");
});

describe("CORS", () => {
  it("プリフライトには認証なしで応答する", async () => {
    const res = await echoApp().request(
      "/parse/classes/Foo",
      {
        method: "OPTIONS",
        headers: {
          Origin: "https://example.com",
          "Access-Control-Request-Method": "PUT",
        },
      },
      env,
    );

    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("access-control-allow-credentials")).toBeNull();
    expect(res.headers.get("access-control-allow-methods")).toBe(
      "GET,POST,PUT,DELETE,OPTIONS",
    );
    expect(
      res.headers.get("access-control-allow-headers")?.split(",").sort(),
    ).toEqual([
      "Content-Type",
      "X-Parse-Application-Id",
      "X-Parse-Client-Version",
      "X-Parse-Installation-Id",
      "X-Parse-Master-Key",
      "X-Parse-REST-API-Key",
      "X-Parse-Revocable-Session",
      "X-Parse-Session-Token",
    ]);
  });

  it.each([
    ["成功", withHeaders(), 200],
    ["認証エラー", {}, 403],
    ["本文の検証エラー", sdkPost({ _method: "PATCH" }), 400],
  ])("%s のレスポンスにも付ける", async (_, init, status) => {
    const { res } = await send(init);
    expect(res.status).toBe(status);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });
});

describe("App ID", () => {
  it("一致すればルートに渡す", async () => {
    const { res, json } = await send(withHeaders());
    expect(res.status).toBe(200);
    expect(json.parse).toEqual({
      applicationId: APP_ID,
      masterKeyProvided: false,
      isMaster: false,
      method: "GET",
    });
  });

  it.each([
    ["欠落", {}],
    ["空", withHeaders({ "X-Parse-Application-Id": "" })],
    ["不一致", withHeaders({ "X-Parse-Application-Id": "wrong" })],
    ["本文で不一致", sdkPost({ _ApplicationId: "wrong" })],
  ])("%s なら 403 / 119", async (_, init) => {
    const { res, json } = await send(init);
    expect(res.status).toBe(403);
    expect(json).toEqual(UNAUTHORIZED);
  });

  it("未定義のルートでも先に検証する", async () => {
    const path = "/parse/unknown";
    expect((await send({}, { path })).res.status).toBe(403);
    expect((await send(withHeaders(), { path })).res.status).toBe(404);
  });

  it("Secret が未設定なら内部エラーにする", async () => {
    const { res, json } = await send(withHeaders(), {
      path: "/parse/echo",
      bindings: { DB: testEnv.DB, SHEET_WRITER: testEnv.SHEET_WRITER },
    });
    expect(res.status).toBe(500);
    expect(json).toEqual({ code: 1, error: "Internal server error." });
  });
});

describe("REST API キー", () => {
  it("既定では検証しない", async () => {
    const init = withHeaders({ "X-Parse-REST-API-Key": "wrong" });
    expect((await send(init)).res.status).toBe(200);
  });

  describe("必須の場合", () => {
    beforeEach(() =>
      setConfig(createDb(testEnv.DB), env, "require_rest_api_key", true),
    );

    it.each([
      ["ヘッダー", withHeaders({ "X-Parse-REST-API-Key": REST_KEY })],
      ["本文", sdkPost({ _RestAPIKey: REST_KEY })],
    ])("%s のキーが一致すれば通す", async (_, init) => {
      expect((await send(init)).res.status).toBe(200);
    });

    it.each([
      ["欠落", withHeaders()],
      ["不一致", withHeaders({ "X-Parse-REST-API-Key": "wrong" })],
    ])("%s なら 403 / 119", async (_, init) => {
      const { res, json } = await send(init);
      expect(res.status).toBe(403);
      expect(json).toEqual(UNAUTHORIZED);
    });
  });
});

describe("ParseContext", () => {
  it("マスターキーとセッショントークンを渡す", async () => {
    const { json } = await send(
      withHeaders({
        "X-Parse-Master-Key": MASTER_KEY,
        "X-Parse-Session-Token": SESSION,
      }),
    );
    expect(json.parse).toMatchObject({
      masterKeyProvided: true,
      isMaster: true,
      sessionToken: SESSION,
    });
  });

  it.each([
    ["不一致", env],
    [
      "Secret 未設定",
      {
        DB: testEnv.DB,
        SHEET_WRITER: testEnv.SHEET_WRITER,
        APPLICATION_ID: APP_ID,
      },
    ],
  ])("マスターキーが%sなら isMaster は false", async (_, bindings) => {
    const { json } = await send(
      withHeaders({ "X-Parse-Master-Key": "wrong" }),
      {
        path: "/parse/echo",
        bindings,
      },
    );
    expect(json.parse).toMatchObject({
      masterKeyProvided: true,
      isMaster: false,
    });
  });
});

describe("本文に認証情報を含む形式", () => {
  it.each(["text/plain", "text/plain;charset=UTF-8", "application/json"])(
    "%s の項目を取り出し、残りを JSON で渡す",
    async (type) => {
      const { json } = await send(
        sdkPost(
          {
            _MasterKey: MASTER_KEY,
            _SessionToken: SESSION,
            _ContentType: "image/png",
            _JavaScriptKey: "unused",
            _ClientVersion: "js6.0.0",
            _InstallationId: "installation",
            _RevocableSession: "1",
            _context: { a: 1 },
            name: "日本語",
            nested: { _method: "GET" },
          },
          { "Content-Type": type },
        ),
      );
      expect(json).toMatchObject({
        route: "POST",
        contentType: "application/json",
        parse: {
          applicationId: APP_ID,
          masterKeyProvided: true,
          isMaster: true,
          sessionToken: SESSION,
          contentType: "image/png",
          method: "POST",
        },
      });
      expect(JSON.parse(json.body)).toEqual({
        name: "日本語",
        nested: { _method: "GET" },
      });
    },
  );

  it.each(["GET", "DELETE"])(
    "_method が %s なら残りの項目をクエリに移す",
    async (method) => {
      const { json } = await send(
        sdkPost({
          _method: method,
          where: { score: { $gt: 1 } },
          order: "-score",
          limit: 10,
          skip: 5,
        }),
        { path: "/parse/echo?skip=1", bindings: env },
      );
      expect(json).toMatchObject({
        route: method,
        parse: { method },
        contentType: null,
        body: "",
      });
      // 同名の項目は URL のクエリを優先する
      expect(json.query).toEqual({
        where: '{"score":{"$gt":1}}',
        order: "-score",
        limit: "10",
        skip: "1",
      });
    },
  );

  it("_method が PUT なら本文がルートの入力検証に届く", async () => {
    const path = "/parse/validated";
    const ok = await send(sdkPost({ _method: "PUT", score: 1 }), { path });
    expect(ok.res.status).toBe(200);
    expect(ok.json).toEqual({ score: 1 });

    const ng = await send(sdkPost({ _method: "PUT", score: "x" }), { path });
    expect(ng.res.status).toBe(400);
    expect(ng.json).toMatchObject({ code: 111 });
  });

  it("ヘッダーと本文の両方にあればヘッダーを優先する", async () => {
    const { json } = await send(
      sdkPost(
        { _ApplicationId: null, _SessionToken: "body" },
        { "X-Parse-Application-Id": APP_ID, "X-Parse-Session-Token": SESSION },
      ),
    );
    expect(json.parse.sessionToken).toBe(SESSION);
  });

  it.each([
    ["未対応の _method", { _method: "PATCH" }, 142],
    ["改行を含む値", { _SessionToken: "a\nb" }, 142],
    ["文字列でない値", { _SessionToken: 1 }, 111],
  ])("%s は 400 にする", async (_, body, code) => {
    const { res, json } = await send(sdkPost(body));
    expect(res.status).toBe(400);
    expect(json).toMatchObject({ code });
  });

  it.each([
    ["通常のテキスト", "text/plain", "plain"],
    ["壊れた JSON", "text/plain", "{broken"],
    ["空の本文", "text/plain", ""],
    ["認証情報を含まない JSON", "application/json", '{ "a": 1 }'],
    ["対象外の Content-Type", "application/octet-stream", '{"_method":"PUT"}'],
  ])("%s は変更しない", async (_, type, body) => {
    const { json } = await send({
      method: "POST",
      ...withHeaders({ "Content-Type": type }),
      body,
    });
    expect(json).toMatchObject({ route: "POST", contentType: type, body });
  });

  it("上限を超える本文は、ヘッダーに App ID が無ければ 413 にする", async () => {
    const { res, json } = await send(
      sdkPost({ base64: "a".repeat(MAX_TRANSPORT_BYTES) }),
    );
    expect(res.status).toBe(413);
    expect(json).toEqual({ code: 142, error: "Request body is too large." });
  });

  it("上限を超える本文も、ヘッダーに App ID があればそのまま渡す", async () => {
    const body = `${"a".repeat(MAX_TRANSPORT_BYTES)}end`;
    const { res, json } = await send({
      method: "POST",
      ...withHeaders({ "Content-Type": "text/plain" }),
      body,
    });
    expect(res.status).toBe(200);
    expect(json.body === body).toBe(true);
  });

  it("UTF-8 でないテキストのバイト列を保つ", async () => {
    const api = createParseApi();
    api.post("/raw", async (c) => c.body(await c.req.arrayBuffer()));
    const bytes = new Uint8Array([0x7b, 0x93, 0xfa, 0x96, 0x7b]);
    const res = await createApp({ parseApi: api }).request(
      "/parse/raw",
      {
        method: "POST",
        ...withHeaders({ "Content-Type": "text/plain" }),
        body: bytes,
      },
      env,
    );
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
  });
});

describe("ベースパス", () => {
  it("変更できる", async () => {
    const app = echoApp({ parseBasePath: "/api/v1" });
    const request = (path: string) => app.request(path, withHeaders(), env);
    expect((await request("/api/v1/echo")).status).toBe(200);
    expect((await request("/parse/echo")).status).toBe(404);
    expect((await request("/api/v1x/echo")).status).toBe(404);
  });

  it("ベースパス自体も検証の対象にする", async () => {
    expect((await send({}, { path: "/parse" })).res.status).toBe(403);
  });

  it("/health は認証も CORS も適用しない", async () => {
    const { res } = await send({}, { path: "/health" });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });
});

it("秘匿情報をエラーレスポンスにもログにも出さない", async () => {
  await setConfig(createDb(testEnv.DB), env, "require_rest_api_key", true);
  const sent = crypto.randomUUID();
  const responses = await Promise.all([
    send(withHeaders({ "X-Parse-Application-Id": sent })),
    send(withHeaders({ "X-Parse-REST-API-Key": sent })),
    send(sdkPost({ _MasterKey: `${sent}\n` })),
    send(sdkPost({ _RestAPIKey: REST_KEY, _method: sent })),
    send(withHeaders({ "X-Parse-REST-API-Key": sent }), {
      path: "/parse/echo",
      bindings: {
        DB: testEnv.DB,
        SHEET_WRITER: testEnv.SHEET_WRITER,
        APPLICATION_ID: APP_ID,
      },
    }),
  ]);

  expect(responses.map(({ res }) => res.status)).toEqual([
    403, 403, 400, 400, 500,
  ]);
  const output = [
    ...responses.map(({ text }) => text),
    JSON.stringify(logged.mock.calls),
  ].join();
  for (const secret of [sent, APP_ID, REST_KEY, MASTER_KEY]) {
    expect(output).not.toContain(secret);
  }
});
