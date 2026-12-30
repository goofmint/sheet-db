import { createExecutionContext } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { RESERVED_COLUMNS } from "@sheetdb/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { fakeClient, sheet } from "../../test/fake-sheets-client.ts";
import { createApp } from "../app.ts";
import { dropSheetCache, ingestSheet } from "../cache/index.ts";
import { setConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import { cacheRows, cacheSheets, configs } from "../db/schema.ts";
import { setSheetWriterDependencies } from "../do/index.ts";
import type { Bindings } from "../env.ts";
import { setFileStorageFactory } from "../files/index.ts";
import { DEFAULT_SHEETS } from "../sheets/index.ts";
import { MemoryStorageProvider } from "../storage/index.ts";

/** アップロードしたファイルを、`File` 型のフィールドとして CRUD で扱う結合テスト。 */

const APP_ID = crypto.randomUUID();
const MASTER_KEY = crypto.randomUUID();
const env: Bindings = {
  DB: testEnv.DB,
  SHEET_WRITER: testEnv.SHEET_WRITER,
  APPLICATION_ID: APP_ID,
  MASTER_KEY,
};
const db = createDb(testEnv.DB);
const app = createApp();

const COLUMNS = [...RESERVED_COLUMNS, "title", "photo"];
const NOT_FOUND = { status: 404, body: { code: 101 } };

let storage: MemoryStorageProvider;
let fake: ReturnType<typeof fakeClient>;

beforeEach(async () => {
  for (const table of [cacheRows, cacheSheets, configs]) await db.delete(table);
  // 用意していないシートへのアクセスで、実際の API を呼ばないようにする
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected"));
  await setConfig(db, env, "spreadsheet_id", "files-field-test");
  storage = new MemoryStorageProvider();
  setFileStorageFactory(() => storage);
  const reserved = RESERVED_COLUMNS.map(() => "");
  fake = fakeClient({
    _Files: sheet([
      [...RESERVED_COLUMNS, ...Object.keys(DEFAULT_SHEETS._Files)],
      [
        ...reserved,
        ...Object.values(DEFAULT_SHEETS._Files).map((m) => JSON.stringify(m)),
      ],
    ]),
    Post: sheet([
      [...COLUMNS],
      [...reserved, '{"type":"string"}', '{"type":"file"}'],
    ]),
  });
  setSheetWriterDependencies({
    createClient: () => Promise.resolve(fake.client),
  });
  await ingest("Post");
});
afterEach(() => {
  setFileStorageFactory();
  setSheetWriterDependencies();
  vi.restoreAllMocks();
});

/**
 * キャッシュを捨て、シートの内容だけから作り直す。
 * 捨てずに読み直すと、同じ秒の書き込みとの競合とみなされ、置き換わらないことがある。
 */
async function ingest(sheetName: string) {
  await dropSheetCache(db, sheetName);
  const { replaced } = await ingestSheet(fake.client, db, sheetName, {
    ttlSeconds: 1800,
  });
  expect(replaced).toBe(true);
}

async function request(
  method: string,
  path: string,
  body?: BodyInit,
  headers: Record<string, string> = {},
) {
  const res = await app.request(
    `/parse${path}`,
    {
      method,
      headers: { "X-Parse-Application-Id": APP_ID, ...headers },
      ...(body !== undefined && { body }),
    },
    env,
    createExecutionContext(),
  );
  const json: Record<string, unknown> = await res.json();
  return { status: res.status, body: json };
}

const send = (method: string, path: string, body: unknown) =>
  request(method, path, JSON.stringify(body), {
    "Content-Type": "application/json",
  });
const get = (path: string) => request("GET", path);

const uploadedSchema = z.strictObject({ name: z.string(), url: z.string() });

/** アップロードし、応答を `File` 型の値にする。 */
async function upload(fileName: string) {
  const { status, body } = await request(
    "POST",
    `/files/${fileName}`,
    new Uint8Array([1, 2, 3]),
    { "X-Parse-Master-Key": MASTER_KEY },
  );
  expect(status).toBe(201);
  return { __type: "File", ...uploadedSchema.parse(body) };
}

async function create(className: string, fields: Record<string, unknown>) {
  const { status, body } = await send("POST", `/classes/${className}`, fields);
  expect(status).toBe(201);
  return `/classes/${className}/${String(body.objectId)}`;
}

/** 条件に一致した行の `title`。 */
async function titles(where: unknown) {
  const query = new URLSearchParams({ where: JSON.stringify(where) });
  const { status, body } = await get(`/classes/Post?${query.toString()}`);
  expect(status).toBe(200);
  return (body.results as Record<string, unknown>[]).map((row) => row.title);
}

/** `Post` の最初のデータ行の `photo` セル。 */
const photoCell = () => fake.cells("Post")[2]?.[COLUMNS.indexOf("photo")];

/** ファイル本体と、`_Files` の行の両方が残っていることを確かめる。 */
function expectFileKept(name: string) {
  expect(storage.files.has(name)).toBe(true);
  const [header = [], , ...rows] = fake.cells("_Files");
  const column = header.indexOf("name");
  expect(rows.map((cells) => cells[column])).toContain(name);
}

describe("File 型のフィールド", () => {
  it("アップロードしたファイルを保存し、単体取得と一覧で返す", async () => {
    const photo = await upload("a.png");
    const path = await create("Post", { photo });

    expect(JSON.parse(String(photoCell()))).toEqual(photo);
    expect((await get(path)).body.photo).toEqual(photo);

    // 書き込み時のキャッシュではなく、シートの内容からも復元できる
    await ingest("Post");
    expect((await get(path)).body.photo).toEqual(photo);
    expect((await get("/classes/Post")).body.results).toMatchObject([
      { photo },
    ]);
  });

  it("無いクラスとカラムは、file 型で追加する", async () => {
    const photo = await upload("a.png");
    const path = await create("Album", { cover: photo });

    const [header = [], metadata = []] = fake.cells("Album");
    expect(JSON.parse(String(metadata[header.indexOf("cover")]))).toMatchObject(
      { type: "file" },
    );
    await ingest("Album");
    expect((await get(path)).body.cover).toEqual(photo);
  });

  it("url は省略でき、name と url 以外の項目は保存しない", async () => {
    const path = await create("Post", {
      photo: { __type: "File", name: "a.png", extra: 1 },
    });

    const photo = { __type: "File", name: "a.png" };
    expect(JSON.parse(String(photoCell()))).toEqual(photo);
    expect((await get(path)).body.photo).toEqual(photo);
  });

  it("配列の中のファイルも保持する", async () => {
    const photos = [await upload("a.png"), await upload("b.png")];
    const path = await create("Album", { photos });

    await ingest("Album");
    expect((await get(path)).body.photos).toEqual(photos);
  });

  it("別のファイルに置き換えても、元のファイルは残す", async () => {
    const [before, after] = [await upload("a.png"), await upload("b.png")];
    const path = await create("Post", { title: "t", photo: before });

    expect(await send("PUT", path, { photo: after })).toMatchObject({
      status: 200,
    });

    expect(JSON.parse(String(photoCell()))).toEqual(after);
    expect((await get(path)).body).toMatchObject({ title: "t", photo: after });
    expectFileKept(before.name);
  });

  it("Delete 操作で、フィールドだけを空にする", async () => {
    const photo = await upload("a.png");
    const path = await create("Post", { title: "t", photo });

    const { status, body } = await send("PUT", path, {
      photo: { __op: "Delete" },
    });

    expect(status).toBe(200);
    expect(Object.keys(body)).toEqual(["updatedAt"]);
    expect(photoCell()).toBe("");
    const saved = (await get(path)).body;
    expect(saved.title).toBe("t");
    expect(saved).not.toHaveProperty("photo");
    expectFileKept(photo.name);
  });

  it("オブジェクトを削除すると行を空にし、ファイルは残す", async () => {
    const photo = await upload("a.png");
    const path = await create("Post", { photo });

    expect(await request("DELETE", path)).toEqual({ status: 200, body: {} });

    expect(fake.cells("Post")[2]?.every((cell) => cell === "")).toBe(true);
    expect(await get(path)).toMatchObject(NOT_FOUND);
    expect(await request("DELETE", path)).toMatchObject(NOT_FOUND);
    expectFileKept(photo.name);
  });

  it("ファイルを削除しても、フィールドの参照は残す", async () => {
    const photo = await upload("a.png");
    const path = await create("Post", { photo });
    await ingest("_Files");

    expect(
      await request("DELETE", `/files/${photo.name}`, undefined, {
        "X-Parse-Master-Key": MASTER_KEY,
      }),
    ).toEqual({ status: 200, body: {} });

    expect(storage.files.has(photo.name)).toBe(false);
    expect((await get(path)).body.photo).toEqual(photo);
    await ingest("Post");
    expect((await get(path)).body.photo).toEqual(photo);
  });
});

describe("検索", () => {
  it("ファイル名と、値の有無で絞り込める", async () => {
    const [a, b] = [await upload("a.png"), await upload("b.png")];
    await create("Post", { title: "a", photo: a });
    await create("Post", { title: "b", photo: b });
    await create("Post", { title: "none" });

    expect(await titles({ "photo.name": a.name })).toEqual(["a"]);
    expect(await titles({ "photo.name": { $in: [b.name] } })).toEqual(["b"]);
    expect(await titles({ photo: { $exists: true } })).toEqual(["a", "b"]);
    expect(await titles({ photo: { $exists: false } })).toEqual(["none"]);
  });

  it("File の値との等価比較は 102", async () => {
    const where = JSON.stringify({ photo: { __type: "File", name: "a.png" } });

    expect(
      await get(`/classes/Post?where=${encodeURIComponent(where)}`),
    ).toMatchObject({ status: 400, body: { code: 102 } });
  });
});

describe("不正な値は 111", () => {
  const rejected = { status: 400, body: { code: 111 } };
  const invalid: [string, unknown][] = [
    ["name が無い", { __type: "File", url: "https://files.example.com/a" }],
    ["name が空", { __type: "File", name: "" }],
    ["name が文字列でない", { __type: "File", name: 1 }],
    ["url が文字列でない", { __type: "File", name: "a.png", url: 1 }],
    ["url が null", { __type: "File", name: "a.png", url: null }],
  ];

  it.each([...invalid, ["File でない", "a.png"] as [string, unknown]])(
    "既存のカラム: %s",
    async (_, photo) => {
      const valid = { __type: "File", name: "a.png" };
      const path = await create("Post", { photo: valid });

      expect(await send("POST", "/classes/Post", { photo })).toMatchObject(
        rejected,
      );
      expect(await send("PUT", path, { photo })).toMatchObject(rejected);

      expect(fake.cells("Post")).toHaveLength(3);
      expect((await get(path)).body.photo).toEqual(valid);
    },
  );

  it.each(invalid)("新しいカラム: %s", async (_, cover) => {
    expect(await send("POST", "/classes/Post", { cover })).toMatchObject(
      rejected,
    );
    expect(fake.cells("Post")[0]).toEqual(COLUMNS);
  });
});
