import { createExecutionContext } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { RESERVED_COLUMNS } from "@sheetdb/shared";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from "vitest";
import { fakeClient, sheet } from "../../test/fake-sheets-client.ts";
import { createApp } from "../app.ts";
import { createSession } from "../auth/index.ts";
import { setConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import { configs, sessions } from "../db/schema.ts";
import { setSheetWriterDependencies } from "../do/index.ts";
import type { Bindings } from "../env.ts";
import { setFileStorageFactory } from "../files/index.ts";
import { createParseApi } from "../parse-api.ts";
import { DEFAULT_SHEETS } from "../sheets/index.ts";
import { SheetsApiError } from "../sheets/errors.ts";
import { MemoryStorageProvider, StorageError } from "../storage/index.ts";
import { logsOf } from "../../test/logs.ts";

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

const COLUMNS = [...RESERVED_COLUMNS, ...Object.keys(DEFAULT_SHEETS._Files)];
const CONTENT = new Uint8Array([0, 1, 2, 253, 254, 255]);
const LIMIT = 10;
/** どの主体にも権限が無い行の ACL カラム。 */
const NO_ACL = {
  _public_read: false,
  _public_update: false,
  _public_delete: false,
  _users_read: "[]",
  _users_update: "[]",
  _users_delete: "[]",
  _groups_read: "[]",
  _groups_update: "[]",
  _groups_delete: "[]",
};
const HASHED = /^[0-9a-f]{64}\.png$/;

let storage: MemoryStorageProvider;
let fake: ReturnType<typeof fakeClient>;
let log: MockInstance<typeof console.error>;

beforeEach(async () => {
  for (const table of [configs, sessions]) await db.delete(table);
  await setConfig(db, env, "spreadsheet_id", "files-test");
  await setConfig(db, env, "max_file_size_bytes", LIMIT);
  storage = new MemoryStorageProvider();
  setFileStorageFactory(() => storage);
  fake = fakeClient({
    _Files: sheet([
      [...COLUMNS],
      [
        ...RESERVED_COLUMNS.map(() => ""),
        ...Object.values(DEFAULT_SHEETS._Files).map((m) => JSON.stringify(m)),
      ],
    ]),
  });
  setSheetWriterDependencies({
    createClient: () => Promise.resolve(fake.client),
    afterWrite: () => Promise.resolve(),
  });
  log = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  setFileStorageFactory();
  setSheetWriterDependencies();
  vi.restoreAllMocks();
});

async function send(fileName: string, init: RequestInit) {
  const res = await app.request(
    `/parse/files/${fileName}`,
    { method: "POST", ...init },
    env,
    createExecutionContext(),
  );
  const body: Record<string, unknown> = await res.json();
  return { status: res.status, body, location: res.headers.get("location") };
}

const upload = (
  fileName: string,
  body: BodyInit | null = CONTENT,
  headers: Record<string, string> = master,
) =>
  send(fileName, {
    headers: { "X-Parse-Application-Id": APP_ID, ...headers },
    body,
  });

/** JavaScript SDK と同じく、認証情報を本文に含めて送る。 */
const sdkUpload = (fileName: string, fields: Record<string, unknown>) =>
  send(fileName, {
    headers: { "Content-Type": "text/plain" },
    body: JSON.stringify({
      _ApplicationId: APP_ID,
      _MasterKey: MASTER_KEY,
      ...fields,
    }),
  });

/** `_Files` のデータ行。空欄行は含まない。 */
function rows() {
  return fake
    .cells("_Files")
    .slice(2)
    .filter((cells) => cells.some((cell) => cell !== ""))
    .map((cells) =>
      Object.fromEntries(COLUMNS.map((column, i) => [column, cells[i] ?? ""])),
    );
}

function expectNothingSaved() {
  expect(storage.files.size).toBe(0);
  expect(rows()).toEqual([]);
}

const size = (bytes: number) => ({ "Content-Length": String(bytes) });

describe("POST /files/:fileName", () => {
  it("ハッシュ名で保存して _Files に記録し、直接 URL を返す", async () => {
    const { status, body, location } = await upload("Photo.PNG", CONTENT, {
      ...master,
      ...size(CONTENT.length),
      "Content-Type": "image/png",
    });

    expect(status).toBe(201);
    const name = String(body.name);
    expect(name).toMatch(HASHED);
    const url = `https://files.example.com/${name}`;
    expect(body).toEqual({ name, url });
    expect(location).toBe(url);
    expect(storage.files.get(name)).toEqual({
      bytes: CONTENT,
      contentType: "image/png",
    });
    expect(rows()).toEqual([
      expect.objectContaining({
        name,
        originalName: "Photo.PNG",
        url,
        size: CONTENT.length,
        contentType: "image/png",
        storageKey: name,
        provider: "s3",
        ...NO_ACL,
      }),
    ]);
    expect(rows()[0]?.objectId).toMatch(/^[A-Za-z0-9]{10}$/);
  });

  it("設定 storage_provider を記録し、default_acl は使わない", async () => {
    await setConfig(db, env, "default_acl", { "*": { read: true } });
    await setConfig(db, env, "storage_provider", "google_drive");

    await upload("a.png");

    expect(rows()).toMatchObject([{ provider: "google_drive", ...NO_ACL }]);
  });

  it("Content-Type が無ければ application/octet-stream とする", async () => {
    await upload("a.png");

    expect(rows()).toMatchObject([{ contentType: "application/octet-stream" }]);
  });

  it("同じ名前で送っても、別の名前で保存する", async () => {
    const first = await upload("a.png");
    const second = await upload("a.png");

    expect(first.body.name).not.toBe(second.body.name);
    expect(storage.files.size).toBe(2);
  });

  it.each([
    '{"a": 1}',
    '{"_context": {"x": 1}, "_method": "GET"}',
    '{"base64": "AA==", "_ContentType": "image/png"}',
  ])("ヘッダー認証の JSON ファイル %s を、変更せずに保存する", async (json) => {
    await setConfig(db, env, "max_file_size_bytes", 100);

    const { status, body } = await upload("a.json", json, {
      ...master,
      "Content-Type": "application/json",
    });

    expect(status).toBe(201);
    const saved = storage.files.get(String(body.name));
    expect(new TextDecoder().decode(saved?.bytes)).toBe(json);
    expect(saved?.contentType).toBe("application/json");
  });

  it("元の名前から、パス区切りと制御文字を除いて記録する", async () => {
    const { status } = await upload(encodeURIComponent("../写真\u0000 1.png"));

    expect(status).toBe(201);
    expect(rows()).toMatchObject([{ originalName: "..写真 1.png" }]);
  });

  it("使える文字の無い名前は 142", async () => {
    expect(await upload("%2F")).toMatchObject({
      status: 400,
      body: { code: 142 },
    });
    expectNothingSaved();
  });

  it("_Files に不足しているカラムは、API での追加が禁止でも補う", async () => {
    await setConfig(db, env, "allow_add_column_via_api", false);
    fake = fakeClient({ _Files: sheet([["objectId", "name"], []]) });

    expect(await upload("a.png")).toMatchObject({ status: 201 });
    expect(fake.cells("_Files")[0]).toContain("storageKey");
  });

  it("OpenAPI に定義する", () => {
    const { paths } = api.getOpenAPI31Document({
      openapi: "3.1.0",
      info: { title: "t", version: "1" },
    });

    const operation = paths?.["/files/{fileName}"]?.post;
    expect(operation?.security).toEqual([
      { sessionToken: [] },
      { masterKey: [] },
    ]);
    expect(Object.keys(operation?.responses ?? {})).toEqual([
      "201",
      "400",
      "403",
      "413",
      "500",
    ]);
  });
});

describe("SDK の Base64", () => {
  const base64 = btoa(String.fromCharCode(...CONTENT));

  it("デコードして保存する", async () => {
    const { status, body } = await sdkUpload("a.png", {
      base64,
      _ContentType: "image/png",
      fileData: { metadata: {}, tags: {} },
    });

    expect(status).toBe(201);
    expect(storage.files.get(String(body.name))).toEqual({
      bytes: CONTENT,
      contentType: "image/png",
    });
    expect(rows()).toMatchObject([{ size: CONTENT.length }]);
  });

  it("_ContentType が無くてもデコードする", async () => {
    const { body } = await sdkUpload("a.png", { base64 });

    expect(storage.files.get(String(body.name))).toEqual({
      bytes: CONTENT,
      contentType: "application/octet-stream",
    });
  });

  it.each([
    ["不正な Base64", { base64: "***" }, 142],
    ["文字列でない", { base64: 1 }, 111],
    ["項目が無い", { value: 1 }, 111],
    ["base64 が無い", { _ContentType: "image/png" }, 111],
  ])("%s なら %o は %i", async (_, fields, code) => {
    expect(await sdkUpload("a.png", fields)).toMatchObject({
      status: 400,
      body: { code },
    });
    expectNothingSaved();
  });

  it("内部用のヘッダーを直接送っても、本文を Base64 として扱わない", async () => {
    const { status, body } = await upload("a.png", CONTENT, {
      ...master,
      "Content-Type": "image/png",
      "X-Parse-Body-Content-Type": "text/html",
    });

    expect(status).toBe(201);
    expect(storage.files.get(String(body.name))).toEqual({
      bytes: CONTENT,
      contentType: "image/png",
    });
  });

  it("デコード後の長さで上限を判定する", async () => {
    expect(
      await sdkUpload("a.png", { base64: btoa("a".repeat(LIMIT)) }),
    ).toMatchObject({ status: 201 });
    expect(
      await sdkUpload("a.png", { base64: btoa("a".repeat(LIMIT + 1)) }),
    ).toMatchObject({ status: 413, body: { code: 129 } });
    expect(rows()).toHaveLength(1);
  });

  it("読み込める上限に近い大きさでもデコードできる", async () => {
    const length = 14 * 1024 * 1024;
    await setConfig(db, env, "max_file_size_bytes", length);

    const { status, body } = await sdkUpload("a.png", {
      base64: btoa("a".repeat(length)),
    });

    expect(status).toBe(201);
    expect(storage.files.get(String(body.name))?.bytes).toHaveLength(length);
  });
});

describe("サイズの上限", () => {
  it.each([
    ["Content-Length があれば", (n: number) => size(n)],
    ["Content-Length が無ければ", () => ({})],
    ["Content-Length が不正なら", () => ({ "Content-Length": "x" })],
  ])("%s、上限までを受け付ける", async (_, headers) => {
    const send = (n: number) =>
      upload("a.png", new Uint8Array(n), { ...master, ...headers(n) });

    expect(await send(LIMIT)).toMatchObject({ status: 201 });
    expect(await send(LIMIT + 1)).toMatchObject({
      status: 413,
      body: { code: 129 },
    });
    expect(storage.files.size).toBe(1);
    expect(rows()).toMatchObject([{ size: LIMIT }]);
  });

  it("Content-Length が実際の長さと異なれば保存しない", async () => {
    expect(
      await upload("a.png", CONTENT, { ...master, ...size(1) }),
    ).toMatchObject({ status: 400, body: { code: 130 } });
    expectNothingSaved();
  });

  it("空のファイルは 130", async () => {
    for (const body of [null, new Uint8Array()]) {
      expect(await upload("a.png", body)).toMatchObject({
        status: 400,
        body: { code: 130 },
      });
    }
    expectNothingSaved();
  });
});

describe("認証", () => {
  it("有効なセッションで保存でき、本人の read だけを付ける", async () => {
    const { token } = await createSession(db, {
      userObjectId: "alice00001",
      ttlSeconds: 60,
    });

    expect(
      await upload("a.png", CONTENT, { "X-Parse-Session-Token": token }),
    ).toMatchObject({ status: 201 });
    expect(rows()).toMatchObject([
      { ...NO_ACL, _users_read: '["alice00001"]' },
    ]);
  });

  it.each([
    ["匿名", {}, 206],
    ["無効なセッション", { "X-Parse-Session-Token": "r:invalid" }, 209],
  ])("%s は拒否する", async (_, headers, code) => {
    expect(await upload("a.png", CONTENT, headers)).toMatchObject({
      status: 400,
      body: { code },
    });
    expectNothingSaved();
  });
});

describe("失敗", () => {
  const saveError = {
    status: 400,
    body: { code: 130, error: "Could not save the file." },
  };
  const unavailable = () => new SheetsApiError("server_error", 503);

  it("保存に失敗したら行を追加せず、途中のファイルを消す", async () => {
    const put = storage.put.bind(storage);
    vi.spyOn(storage, "put").mockImplementation(async (...args) => {
      await put(...args);
      throw new Error("secret detail");
    });

    expect(await upload("a.png")).toEqual({ ...saveError, location: null });
    expectNothingSaved();
    expect(log.mock.calls.join()).not.toContain("secret");
  });

  it("保存の取り消しにも失敗したら、元の失敗を返す", async () => {
    vi.spyOn(storage, "put").mockRejectedValue(
      new StorageError("size_mismatch"),
    );
    vi.spyOn(storage, "delete").mockRejectedValue(new Error("down"));

    expect(await upload("a.png")).toMatchObject(saveError);
    expect(logsOf(log)).toEqual([
      expect.objectContaining({
        event: "file_upload_failed",
        errorCode: "size_mismatch",
      }),
      expect.objectContaining({
        event: "file_cleanup_failed",
        errorName: "Error",
      }),
    ]);
  });

  it("行が書かれなければ、ファイルを消す", async () => {
    fake.client.updateValues.mockRejectedValue(unavailable());

    expect(await upload("a.png")).toMatchObject(saveError);
    expectNothingSaved();
  });

  it("行の追加が拒否されたら、空欄化を試みずにファイルを消す", async () => {
    fake = fakeClient();

    expect(await upload("a.png")).toMatchObject(saveError);
    expect(storage.files.size).toBe(0);
    expect(fake.client.clearValues).not.toHaveBeenCalled();
  });

  it("応答だけが失われて行が書かれていたら、行とファイルの両方を消す", async () => {
    const write = fake.client.updateValues.getMockImplementation();
    fake.client.updateValues.mockImplementation(async (...args) => {
      await write?.(...args);
      throw unavailable();
    });

    expect(await upload("a.png")).toMatchObject(saveError);
    expect(fake.client.clearValues).toHaveBeenCalledOnce();
    expectNothingSaved();
  });

  it("行の有無を確かめられなければ、ファイルを残す", async () => {
    fake.client.getSheetValues.mockRejectedValue(unavailable());

    expect(await upload("a.png")).toMatchObject(saveError);
    expect(storage.files.size).toBe(1);
  });

  it("保存先の設定が不足していれば、内部エラーにする", async () => {
    setFileStorageFactory(() => {
      throw new StorageError("not_configured", "s3_bucket");
    });

    expect(await upload("a.png")).toMatchObject({
      status: 500,
      body: { code: 1, error: "Internal server error." },
    });
    expect(log.mock.calls.join()).toContain("s3_bucket");
    expectNothingSaved();
  });
});
