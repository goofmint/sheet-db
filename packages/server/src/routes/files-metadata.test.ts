import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeClient, sheet } from "../../test/fake-sheets-client.ts";
import { groupSeeder } from "../../test/seed-groups.ts";
import { createApp } from "../app.ts";
import { createSession } from "../auth/index.ts";
import { ingestSheet } from "../cache/index.ts";
import { setConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import { cacheRows, cacheSheets, configs, sessions } from "../db/schema.ts";
import { setSheetWriterDependencies } from "../do/index.ts";
import type { Bindings } from "../env.ts";
import { setFileStorageFactory } from "../files/index.ts";
import { createParseApi } from "../parse-api.ts";
import { ensureDefaultSheets } from "../sheets/index.ts";
import { MemoryStorageProvider } from "../storage/index.ts";

const APP_ID = crypto.randomUUID();
const MASTER_KEY = crypto.randomUUID();
const env: Bindings = {
  DB: testEnv.DB,
  SHEET_WRITER: testEnv.SHEET_WRITER,
  APPLICATION_ID: APP_ID,
  MASTER_KEY,
};
const db = createDb(testEnv.DB);
const api = createParseApi();
const app = createApp({ parseApi: api });
const master = { "X-Parse-Master-Key": MASTER_KEY };
const BASE_URL = "https://storage.example.com/bucket";
const ALICE = "alice00001";
const BOB = "bob0000001";
const CAROL = "carol00001";

type Headers = Record<string, string>;
let storage: MemoryStorageProvider;
let fake: ReturnType<typeof fakeClient>;

async function send(
  method: string,
  path: string,
  headers: Headers = {},
  body?: BodyInit,
) {
  const ctx = createExecutionContext();
  const res = await app.request(
    `/parse${path}`,
    {
      method,
      headers: { "X-Parse-Application-Id": APP_ID, ...headers },
      ...(body !== undefined && { body }),
    },
    env,
    ctx,
  );
  const json: Record<string, unknown> = await res.json();
  await waitOnExecutionContext(ctx);
  return { status: res.status, body: json };
}

async function login(userObjectId: string): Promise<Headers> {
  const { token } = await createSession(db, { userObjectId, ttlSeconds: 60 });
  return { "X-Parse-Session-Token": token };
}

/** アップロードして、`_Files` の行の objectId を加えて返す。 */
async function upload(originalName: string, headers: Headers = master) {
  const { status, body } = await send(
    "POST",
    `/files/${originalName}`,
    { ...headers, "Content-Type": "image/png" },
    new Uint8Array([1, 2, 3]),
  );
  expect(status).toBe(201);
  const name = String(body.name);
  const [header = [], , ...rows] = fake.cells("_Files");
  const row = rows.find((cells) => cells[header.indexOf("name")] === name);
  return {
    name,
    url: body.url,
    objectId: String(row?.[header.indexOf("objectId")]),
  };
}

/** シートを直接編集して、キャッシュに取り込み直す。 */
async function editRow(
  objectId: string,
  values: Record<string, string | boolean>,
) {
  const cells = fake.cells("_Files");
  const [header = []] = cells;
  const row = cells.find(
    (line) => line[header.indexOf("objectId")] === objectId,
  );
  if (!row) throw new Error("row not found");
  for (const [column, value] of Object.entries(values)) {
    row[header.indexOf(column)] = value;
  }
  // 直前のアップロードより古い内容とみなされないよう、キャッシュを空にしてから取り込む
  await db.delete(cacheRows).where(eq(cacheRows.sheetName, "_Files"));
  await db.delete(cacheSheets).where(eq(cacheSheets.sheetName, "_Files"));
  await ingestSheet(fake.client, db, "_Files", { ttlSeconds: 1800 });
}

const find = (headers?: Headers, params: Record<string, string> = {}) =>
  send(
    "GET",
    `/classes/_File?${new URLSearchParams({ count: "1", ...params }).toString()}`,
    headers,
  );

const idsOf = ({ body }: Awaited<ReturnType<typeof find>>) =>
  (body.results as { objectId: string }[]).map(({ objectId }) => objectId);

beforeEach(async () => {
  for (const table of [cacheRows, cacheSheets, configs, sessions]) {
    await db.delete(table);
  }
  // 実際の Google API やストレージを呼ばないようにする
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected"));
  await setConfig(db, env, "spreadsheet_id", "files-metadata-test");
  storage = new MemoryStorageProvider(BASE_URL);
  setFileStorageFactory(() => storage);
  fake = fakeClient({ _Files: sheet() });
  await ensureDefaultSheets(fake.client);
  await ingestSheet(fake.client, db, "_Files", { ttlSeconds: 1800 });
  await groupSeeder(db)([{ name: "staff", users: [CAROL], groups: [] }]);
  setSheetWriterDependencies({
    createClient: () => Promise.resolve(fake.client),
  });
});
afterEach(() => {
  setFileStorageFactory();
  setSheetWriterDependencies();
  vi.restoreAllMocks();
});

describe("配信 URL", () => {
  it("アップロードの応答とメタ情報は、保存先の publicUrl を返す", async () => {
    const { name, url, objectId } = await upload("photo.png");

    expect(url).toBe(`${BASE_URL}/${name}`);
    expect(url).toBe(storage.publicUrl(name));
    expect(
      (await send("GET", `/classes/_File/${objectId}`, master)).body.url,
    ).toBe(url);
  });

  it("本文を配信するルートは無く、マスターキー付きの GET でも 404", async () => {
    const { name } = await upload("photo.png");

    for (const path of [
      "/files",
      `/files/${name}`,
      `/files/${APP_ID}/${name}`,
    ]) {
      expect(await send("GET", path, master)).toMatchObject({
        status: 404,
        body: { code: 119 },
      });
    }
  });

  it("OpenAPI にも /files の取得を定義しない", () => {
    const { paths = {} } = api.getOpenAPI31Document({
      openapi: "3.1.0",
      info: { title: "t", version: "1" },
    });
    const operations = Object.entries(paths)
      .filter(([path]) => path.startsWith("/files"))
      .map(([path, item]) => [path, Object.keys(item).sort()]);

    expect(operations).toEqual([["/files/{fileName}", ["delete", "post"]]]);
  });
});

describe("GET /classes/_File", () => {
  it("_Files のカラムを Parse 形式で返す", async () => {
    const alice = await login(ALICE);
    const { name, url, objectId } = await upload("photo.png", alice);
    const expected = {
      objectId,
      name,
      originalName: "photo.png",
      url,
      size: 3,
      contentType: "image/png",
      storageKey: name,
      provider: "s3",
      createdAt: expect.any(String) as string,
      updatedAt: expect.any(String) as string,
      ACL: { [ALICE]: { read: true } },
    };

    expect(await find(alice)).toEqual({
      status: 200,
      body: { results: [expected], count: 1 },
    });
    expect(await send("GET", `/classes/_File/${objectId}`, alice)).toEqual({
      status: 200,
      body: expected,
    });
  });

  it("where、order、limit、skip、keys を使える", async () => {
    for (const name of ["a.png", "b.png", "c.png"]) await upload(name);

    const { body } = await find(master, {
      where: JSON.stringify({ originalName: { $ne: "b.png" } }),
      order: "-originalName",
      limit: "1",
      skip: "1",
      keys: "originalName",
    });

    expect(body).toMatchObject({
      results: [{ originalName: "a.png" }],
      count: 2,
    });
    expect((body.results as object[])[0]).not.toHaveProperty("url");
  });

  it("不正な objectId は 101、不正な where は 102、無効なセッションは 209", async () => {
    expect(await send("GET", "/classes/_File/bad")).toMatchObject({
      status: 404,
      body: { code: 101 },
    });
    expect(await find(undefined, { where: "{" })).toMatchObject({
      status: 400,
      body: { code: 102 },
    });
    expect(await find({ "X-Parse-Session-Token": "r:invalid" })).toMatchObject({
      status: 400,
      body: { code: 209 },
    });
  });
});

describe("_Files の行の ACL", () => {
  it("アップロードした行は、本人とマスターキーだけが読める", async () => {
    const alice = await login(ALICE);
    const own = await upload("own.png", alice);
    const byMaster = await upload("master.png");

    for (const [headers, readable] of [
      [{}, []],
      [await login(BOB), []],
      [alice, [own.objectId]],
      [master, [own.objectId, byMaster.objectId]],
    ] satisfies [Headers, string[]][]) {
      const found = await find(headers);
      expect(idsOf(found).toSorted()).toEqual([...readable].toSorted());
      expect(found.body.count).toBe(readable.length);
      for (const { objectId } of [own, byMaster]) {
        expect(
          (await send("GET", `/classes/_File/${objectId}`, headers)).status,
        ).toBe(readable.includes(objectId) ? 200 : 404);
      }
    }
  });

  it("シートで編集した ACL に従い、public、ユーザー、グループの権限で読める", async () => {
    const open = await upload("open.png");
    const closed = await upload("closed.png");
    await editRow(open.objectId, { _public_read: true });
    await editRow(closed.objectId, {
      _users_read: JSON.stringify([ALICE]),
      _groups_read: JSON.stringify(["staff"]),
    });

    for (const [headers, readable] of [
      [{}, false],
      [await login(BOB), false],
      [await login(ALICE), true],
      [await login(CAROL), true],
      [master, true],
    ] as const) {
      const found = await find(headers, { order: "createdAt" });
      expect(idsOf(found).toSorted()).toEqual(
        (readable ? [open, closed] : [open])
          .map(({ objectId }) => objectId)
          .toSorted(),
      );
      expect(found.body.count).toBe(readable ? 2 : 1);
      expect(
        await send("GET", `/classes/_File/${closed.objectId}`, headers),
      ).toMatchObject(
        readable
          ? { status: 200, body: { name: closed.name, url: closed.url } }
          : { status: 404, body: { code: 101 } },
      );
    }
  });

  it("削除は ACL に関与せず、マスターキーだけで決まる", async () => {
    const open = await upload("open.png");
    const closed = await upload("closed.png");
    await editRow(open.objectId, { _public_read: true, _public_delete: true });

    expect(
      await send("DELETE", `/files/${open.name}`, await login(ALICE)),
    ).toMatchObject({ status: 403, body: { code: 119 } });
    expect(storage.files.has(open.name)).toBe(true);

    expect(await send("DELETE", `/files/${closed.name}`, master)).toEqual({
      status: 200,
      body: {},
    });
    expect(storage.files.has(closed.name)).toBe(false);
    expect(idsOf(await find(master))).toEqual([open.objectId]);
  });
});

it.each([
  ["POST", ""],
  ["PUT", ""],
  ["PUT", "/file000001"],
  ["DELETE", ""],
  ["DELETE", "/file000001"],
])("%s /classes/_File%s は、本文によらず 119", async (method, rest) => {
  const before = structuredClone(fake.cells("_Files"));

  for (const headers of [{}, master]) {
    for (const body of ['{"name":"a"}', "{"]) {
      expect(
        await send(
          method,
          `/classes/_File${rest}`,
          { ...headers, "Content-Type": "application/json" },
          body,
        ),
      ).toEqual({
        status: 400,
        body: {
          code: 119,
          error: "_File is read-only. Use /files to upload or delete files.",
        },
      });
    }
  }
  expect(fake.cells("_Files")).toEqual(before);
});
