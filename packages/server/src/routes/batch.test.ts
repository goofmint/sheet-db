import { createExecutionContext } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { RESERVED_COLUMNS } from "@sheetdb/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeClient, sheet } from "../../test/fake-sheets-client.ts";
import { groupSeeder } from "../../test/seed-groups.ts";
import { createApp } from "../app.ts";
import { createSession } from "../auth/index.ts";
import { dropSheetCache } from "../cache/index.ts";
import { setConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import { configs, sessions } from "../db/schema.ts";
import { setSheetWriterDependencies } from "../do/index.ts";
import type { Bindings } from "../env.ts";
import { createParseApi } from "../parse-api.ts";
import { MAX_BATCH_REQUESTS } from "./batch.ts";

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
const ALICE = "alice00001";

// 要素に届いたリクエストを確かめるためのルートを加える
const api = createParseApi();
api.all("/files/test/echo", async (c) =>
  c.json({
    method: c.req.method,
    query: c.req.query(),
    body: await c.req.text(),
    contentType: c.req.header("content-type") ?? null,
    parse: { ...c.var.parse, applicationId: undefined },
  }),
);
api.get("/files/empty", (c) => c.body(null, 204));
api.get("/files/html", (c) => c.html("<p>secret</p>"));
api.get("/files/odd-error", (c) => c.json({ detail: "secret" }, 502));
const app = createApp({ parseApi: api });

let fake: ReturnType<typeof fakeClient>;

beforeEach(async () => {
  for (const table of [configs, sessions]) await db.delete(table);
  await dropSheetCache(db, "Todo");
  await setConfig(db, env, "spreadsheet_id", "batch-test");
  fake = fakeClient({
    Todo: sheet([
      [...RESERVED_COLUMNS, "title"],
      [...RESERVED_COLUMNS.map(() => ""), '{"type":"string"}'],
    ]),
  });
  setSheetWriterDependencies({
    createClient: () => Promise.resolve(fake.client),
    afterWrite: () => Promise.resolve(),
  });
});
afterEach(() => {
  setSheetWriterDependencies();
  vi.restoreAllMocks();
});

async function send(
  body: unknown,
  headers: Record<string, string> = {},
  { target = app, url = "/parse/batch" } = {},
) {
  const res = await target.request(
    url,
    {
      method: "POST",
      headers: {
        "X-Parse-Application-Id": APP_ID,
        "Content-Type": "application/json",
        ...headers,
      },
      body: JSON.stringify(body),
    },
    env,
    createExecutionContext(),
  );
  return { status: res.status, body: await res.json<unknown>() };
}

const batch = async (
  requests: unknown[],
  headers?: Record<string, string>,
  options?: Parameters<typeof send>[2],
) => {
  const { status, body } = await send({ requests }, headers, options);
  expect(status).toBe(200);
  return body as {
    success?: Record<string, unknown>;
    error?: { code: number; error: string };
  }[];
};

const create = (title: unknown, path = "/parse/classes/Todo") => ({
  method: "POST",
  path,
  body: { title },
});
const echo = (method = "GET", body?: unknown) => ({
  method,
  path: "/files/test/echo",
  body,
});
const titles = () => {
  const [header = [], , ...rows] = fake.cells("Todo");
  return rows.map((row) => row[header.indexOf("title")]);
};

describe("POST /batch", () => {
  it("成功と失敗を、要素と同じ順で返し、失敗後も続ける", async () => {
    const results = await batch([
      create("a"),
      create(1),
      create("x", "/parse/classes/_Secret"),
      { method: "GET", path: "/parse/classes/Todo/short" },
      create("b"),
    ]);

    expect(results).toEqual([
      {
        success: {
          objectId: expect.any(String) as string,
          createdAt: expect.any(String) as string,
        },
      },
      { error: { code: 111, error: expect.any(String) as string } },
      { error: { code: 103, error: expect.any(String) as string } },
      { error: { code: 101, error: expect.any(String) as string } },
      {
        success: {
          objectId: expect.any(String) as string,
          createdAt: expect.any(String) as string,
        },
      },
    ]);
    expect(titles()).toEqual(["a", "b"]);
  });

  it("前の要素が終わってから次の要素を実行する", async () => {
    const events: string[] = [];
    const slowApi = createParseApi();
    slowApi.get("/files/:name", async (c) => {
      const name = c.req.param("name");
      events.push(`start ${name}`);
      await scheduler.wait(name === "a" ? 20 : 0);
      events.push(`end ${name}`);
      return c.json({});
    });

    await batch(
      ["a", "b"].map((name) => ({ method: "GET", path: `/files/${name}` })),
      {},
      { target: createApp({ parseApi: slowApi }) },
    );

    expect(events).toEqual(["start a", "end a", "start b", "end b"]);
  });

  it("空の配列には空の配列を返す", async () => {
    expect(await batch([])).toEqual([]);
  });

  it("50 件まで実行し、51 件は 1 件も実行せず 107 にする", async () => {
    const requests = Array.from({ length: MAX_BATCH_REQUESTS }, () => echo());
    const results = await batch(requests);
    expect(results).toHaveLength(50);
    expect(results.every(({ success }) => success)).toBe(true);

    const rejected = await send({
      requests: Array.from({ length: 51 }, () => create("a")),
    });
    expect(rejected).toMatchObject({ status: 400, body: { code: 107 } });
    expect(titles()).toEqual([]);
  });

  it("transaction: true は 119 で拒否し、false は受け付ける", async () => {
    expect(
      await send({ requests: [create("a")], transaction: true }),
    ).toMatchObject({ status: 400, body: { code: 119 } });
    expect(titles()).toEqual([]);

    expect(
      await send({ requests: [create("a")], transaction: false }),
    ).toMatchObject({ status: 200 });
    expect(titles()).toEqual(["a"]);
  });

  it.each([
    ["requests が無い", {}, 111],
    ["requests が配列でない", { requests: "a" }, 111],
    ["path が無い", { requests: [create("a"), { method: "GET" }] }, 111],
    [
      "body がオブジェクトでない",
      { requests: [create("a"), echo("POST", [1])] },
      111,
    ],
    ["method が未対応", { requests: [create("a"), echo("PATCH")] }, 142],
  ])("%s なら、1 件も実行せず拒否する", async (_, body, code) => {
    expect(await send(body)).toMatchObject({ status: 400, body: { code } });
    expect(titles()).toEqual([]);
  });
});

describe("要素のパス", () => {
  it.each([
    ["/parse", "/parse/files/test/echo"],
    ["/parse", "/files/test/echo"],
    ["/api/v1", "/api/v1/files/test/echo"],
    ["/api/v1", "/files/test/echo"],
  ])("ベースパス %s で %s を実行する", async (parseBasePath, path) => {
    const [result] = await batch(
      [{ method: "GET", path }],
      // クライアントが送った内部用ヘッダーは使わない
      { "X-SheetDB-Base-Path": "/evil" },
      {
        target: createApp({ parseApi: api, parseBasePath }),
        url: `${parseBasePath}/batch`,
      },
    );
    expect(result).toHaveProperty("success.method", "GET");
  });

  it.each([
    "/parse/batch",
    "/batch",
    "/batch/",
    "/batch?a=1",
    "/parse/classes/../batch",
    "/classes/%2e%2e/batch",
    "/parse/parse/batch",
    "/parse/login",
    "/parse",
    "/health",
    "/other/classes/Todo",
    "/classesX",
    "//evil.example/classes/Todo",
    "https://evil.example/parse/classes/Todo",
    "classes/Todo",
    "",
  ])("%j はその要素だけ 107 にする", async (path) => {
    const results = await batch([{ method: "POST", path }, echo()]);
    expect(results[0]).toMatchObject({ error: { code: 107 } });
    expect(results[1]).toHaveProperty("success");
  });

  it.each(["/classes", "/users", "/roles/v1", "/files"])(
    "要素のパスと区別できないベースパス %s は、起動時に拒否する",
    (parseBasePath) => {
      expect(() => createApp({ parseBasePath })).toThrow("parseBasePath");
    },
  );

  it.each(["", "/parse"])(
    "ベースパス %j を付けても省いても、同じクラスを操作する",
    async (prefix) => {
      // `users` は `/users`（`_Users`）とは別の、通常のクラス
      const [result] = await batch([create("a", `${prefix}/classes/users`)]);
      expect(result).toHaveProperty("success.objectId");
      expect(fake.cells("users")).toHaveLength(3);
    },
  );

  it("未定義のルートは 119 にする", async () => {
    expect(
      await batch([{ method: "GET", path: "/parse/files/a/b/c/d" }]),
    ).toEqual([{ error: { code: 119, error: "Route not found." } }]);
  });
});

describe("要素への引き継ぎ", () => {
  it.each(["POST", "PUT"])(
    "%s の本文を JSON でそのまま渡す",
    async (method) => {
      const body = { a: 1, nested: { b: [null, "あ"] }, _MasterKey: "x" };
      const [result] = await batch([echo(method, body)]);

      expect(result?.success).toMatchObject({
        method,
        contentType: "application/json",
        parse: { isMaster: false },
      });
      expect(JSON.parse(String(result?.success?.body))).toEqual(body);
    },
  );

  it("本文を省略した POST には空のオブジェクトを渡す", async () => {
    const [result] = await batch([echo("POST")]);
    expect(result?.success).toMatchObject({ body: "{}" });
  });

  it.each(["GET", "DELETE"])("%s の本文はクエリに移す", async (method) => {
    const [result] = await batch([
      {
        method,
        path: "/parse/files/test/echo?limit=1",
        body: { where: { a: 1 }, keys: "a", limit: 5 },
      },
    ]);
    expect(result?.success).toMatchObject({
      method,
      query: { where: '{"a":1}', keys: "a", limit: "1" },
      body: "",
    });
  });

  it("マスターキーとセッションをすべての要素に渡す", async () => {
    const results = await batch([echo(), echo()], {
      "X-Parse-Master-Key": MASTER_KEY,
      "X-Parse-Session-Token": "r:token",
    });
    expect(results).toHaveLength(2);
    for (const { success } of results) {
      expect(success).toMatchObject({
        parse: { isMaster: true, sessionToken: "r:token" },
      });
    }
  });

  it("SDK が本文に認証情報を含める形式でも引き継ぐ", async () => {
    const { body } = await send({
      _MasterKey: MASTER_KEY,
      requests: [echo()],
    });
    expect(body).toMatchObject([{ success: { parse: { isMaster: true } } }]);
  });

  it("要素の実行に、セッションの検証と ACL を適用する", async () => {
    await groupSeeder(db)([]);
    const { token } = await createSession(db, {
      userObjectId: ALICE,
      ttlSeconds: 60,
    });
    const get = { method: "GET", path: "/parse/users/me" };

    const [invalid] = await batch([create("a")], {
      "X-Parse-Session-Token": "r:invalid",
    });
    expect(invalid).toMatchObject({ error: { code: 209 } });
    const [missing] = await batch([get]);
    expect(missing).toMatchObject({ error: { code: 206 } });
    const [valid] = await batch([create("a")], {
      "X-Parse-Session-Token": token,
    });
    expect(valid).toHaveProperty("success.objectId");
  });

  it("認証に失敗したら、全体を 403 で拒否する", async () => {
    expect(
      await send(
        { requests: [create("a")] },
        { "X-Parse-Master-Key": "wrong" },
      ),
    ).toMatchObject({ status: 403, body: { code: 119 } });
    expect(titles()).toEqual([]);
  });
});

describe("要素の応答", () => {
  it("空の応答は空のオブジェクトにする", async () => {
    expect(await batch([{ method: "GET", path: "/files/empty" }])).toEqual([
      { success: {} },
    ]);
  });

  it.each(["/files/html", "/files/odd-error"])(
    "%s のような想定外の応答は、内容を返さず内部エラーにする",
    async (path) => {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      expect(await batch([{ method: "GET", path }])).toEqual([
        { error: { code: 1, error: "Internal server error." } },
      ]);
      expect(JSON.stringify(log.mock.calls)).not.toContain("secret");
    },
  );
});

it("OpenAPI に件数の上限とエラーを出力する", () => {
  const doc = createParseApi().getOpenAPIDocument({
    openapi: "3.0.0",
    info: { title: "test", version: "1" },
  });
  const operation = doc.paths["/batch"]?.post;
  expect(operation?.requestBody).toHaveProperty(
    "content.application/json.schema.properties.requests.maxItems",
    MAX_BATCH_REQUESTS,
  );
  expect(Object.keys(operation?.responses ?? {})).toEqual(
    expect.arrayContaining(["200", "400", "403", "500"]),
  );
});
