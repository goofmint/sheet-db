import { createExecutionContext } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { RESERVED_COLUMNS, type StorageProviderName } from "@sheetdb/shared";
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
import { getSheetRowsFromCache, ingestSheet } from "../cache/index.ts";
import { setConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import { cacheRows, cacheSheets, configs, sessions } from "../db/schema.ts";
import { setSheetWriterDependencies } from "../do/index.ts";
import type { Bindings } from "../env.ts";
import { setFileStorageFactory } from "../files/index.ts";
import { createParseApi } from "../parse-api.ts";
import { DEFAULT_SHEETS } from "../sheets/index.ts";
import { SheetsApiError } from "../sheets/errors.ts";
import {
  GoogleDriveStorageProvider,
  MemoryStorageProvider,
  StorageError,
} from "../storage/index.ts";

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

const COLUMNS = [...RESERVED_COLUMNS, ...Object.keys(DEFAULT_SHEETS._Files)];
const NAME = `${"a".repeat(64)}.png`;
const KEPT = `${"b".repeat(64)}.png`;
const DRIVE = `${"c".repeat(64)}.png`;
const BROKEN = `${"d".repeat(64)}.png`;
const NO_KEY = `${"e".repeat(64)}.png`;
const BAD_KEY = `${"f".repeat(64)}.png`;
const ALL_NAMES = [NAME, KEPT, DRIVE, BROKEN, NO_KEY, BAD_KEY];
const ALL_IDS = ALL_NAMES.map((_, i) => `file00000${String(i + 1)}`);

let storages: Record<StorageProviderName, MemoryStorageProvider>;
let fake: ReturnType<typeof fakeClient>;
let log: MockInstance<typeof console.error>;

function record(
  objectId: string,
  name: string,
  values: Record<string, string> = {},
) {
  const row: Record<string, string | boolean> = {
    objectId,
    name,
    url: `https://files.example.com/${name}`,
    storageKey: name,
    provider: "s3",
    _public_read: true,
    ...values,
  };
  return COLUMNS.map((column) => row[column] ?? "");
}

beforeEach(async () => {
  for (const table of [configs, sessions, cacheRows, cacheSheets]) {
    await db.delete(table);
  }
  await setConfig(db, env, "spreadsheet_id", "files-delete-test");

  storages = {
    s3: new MemoryStorageProvider(),
    google_drive: new MemoryStorageProvider(),
  };
  const body = new Uint8Array([1]);
  const options = { contentType: "image/png", size: 1 };
  for (const storage of Object.values(storages)) {
    for (const key of ALL_NAMES) {
      await storage.put(key, body, options);
    }
  }
  setFileStorageFactory(({ storage_provider }) => storages[storage_provider]);

  fake = fakeClient({
    _Files: sheet([
      [...COLUMNS],
      [
        ...RESERVED_COLUMNS.map(() => ""),
        ...Object.values(DEFAULT_SHEETS._Files).map((m) => JSON.stringify(m)),
      ],
      record("file000001", NAME),
      record("file000002", KEPT),
      record("file000003", DRIVE, { provider: "google_drive" }),
      record("file000004", BROKEN, { provider: "ftp" }),
      record("file000005", NO_KEY, { storageKey: "" }),
      record("file000006", BAD_KEY, { storageKey: "not-a-hash" }),
    ]),
  });
  setSheetWriterDependencies({
    createClient: () => Promise.resolve(fake.client),
  });
  await ingestSheet(fake.client, db, "_Files", { ttlSeconds: 1800 });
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
    init,
    env,
    createExecutionContext(),
  );
  return { status: res.status, body: await res.json() };
}

const remove = (
  fileName: string,
  headers: Record<string, string> = { "X-Parse-Master-Key": MASTER_KEY },
) =>
  send(fileName, {
    method: "DELETE",
    headers: { "X-Parse-Application-Id": APP_ID, ...headers },
  });

/** シートのデータ行にある `name`。空欄の行は空文字になる。 */
const names = () =>
  fake
    .cells("_Files")
    .slice(2)
    .map((cells) => cells[COLUMNS.indexOf("name")] ?? "");
const cachedIds = async () =>
  (await getSheetRowsFromCache(db, "_Files")).map(({ objectId }) => objectId);

async function expectNothingDeleted() {
  for (const { files } of Object.values(storages))
    expect(files.size).toBe(ALL_NAMES.length);
  expect(names()).toEqual(ALL_NAMES);
  expect(await cachedIds()).toEqual(ALL_IDS);
}

const OK = { status: 200, body: {} };
const NOT_FOUND = {
  status: 400,
  body: { code: 153, error: "File not found." },
};
const FAILED = {
  status: 400,
  body: { code: 153, error: "Could not delete the file." },
};

describe("DELETE /files/:fileName", () => {
  it("ファイルを消し、行番号を保ったまま行を空欄にして、キャッシュから除く", async () => {
    expect(await remove(NAME)).toEqual(OK);

    expect(storages.s3.files.has(NAME)).toBe(false);
    expect(storages.s3.files.size).toBe(ALL_NAMES.length - 1);
    expect(names()).toEqual(["", ...ALL_NAMES.slice(1)]);
    expect(fake.cells("_Files")[2]?.every((cell) => cell === "") ?? true).toBe(
      true,
    );
    expect(await cachedIds()).toEqual(ALL_IDS.slice(1));
  });

  it("現在の storage_provider ではなく、行の provider から消す", async () => {
    await setConfig(db, env, "storage_provider", "s3");

    expect(await remove(DRIVE)).toEqual(OK);

    expect(storages.google_drive.files.has(DRIVE)).toBe(false);
    expect(storages.s3.files.has(DRIVE)).toBe(true);
  });

  it("Google Drive では storageKey の名前で探したファイルを消す", async () => {
    const sent: string[] = [];
    setFileStorageFactory(
      () =>
        new GoogleDriveStorageProvider({
          folderId: "folder-1",
          getTokenProvider: () =>
            Promise.resolve({
              getAccessToken: () => Promise.resolve("dummy-token"),
              invalidate: () => undefined,
            }),
          fetch: (url, init) => {
            const { pathname, searchParams } = new URL(url);
            sent.push(
              [init.method, pathname, searchParams.get("q")].join(" ").trim(),
            );
            return Promise.resolve(
              init.method === "GET"
                ? Response.json({ files: [{ id: "drive-1" }] })
                : new Response(null, { status: 204 }),
            );
          },
        }),
    );

    expect(await remove(DRIVE)).toEqual(OK);

    expect(sent).toEqual([
      `GET /drive/v3/files name = '${DRIVE}' and 'folder-1' in parents`,
      "DELETE /drive/v3/files/drive-1",
    ]);
    expect(names()[2]).toBe("");
  });

  it("SDK の _method 形式でも削除できる", async () => {
    const res = await send(NAME, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({
        _ApplicationId: APP_ID,
        _MasterKey: MASTER_KEY,
        _method: "DELETE",
      }),
    });

    expect(res).toEqual(OK);
    expect(storages.s3.files.has(NAME)).toBe(false);
    expect(names()[0]).toBe("");
  });

  it("ファイルが既に無くても、行を空欄にする", async () => {
    storages.s3.files.delete(NAME);

    expect(await remove(NAME)).toEqual(OK);
    expect(names()[0]).toBe("");
  });

  it("OpenAPI に定義する", () => {
    const { paths } = api.getOpenAPI31Document({
      openapi: "3.1.0",
      info: { title: "t", version: "1" },
    });

    const operation = paths?.["/files/{fileName}"]?.delete;
    expect(operation?.security).toEqual([{ masterKey: [] }]);
    expect(Object.keys(operation?.responses ?? {})).toEqual([
      "200",
      "400",
      "403",
      "500",
    ]);
  });
});

describe("S3 互換ストレージ", () => {
  const s3Env: Bindings = {
    ...env,
    S3_ACCESS_KEY_ID: "dummy-id",
    S3_SECRET_ACCESS_KEY: "dummy-secret",
  };
  const removeFromS3 = async () => {
    const res = await app.request(
      `/parse/files/${NAME}`,
      {
        method: "DELETE",
        headers: {
          "X-Parse-Application-Id": APP_ID,
          "X-Parse-Master-Key": MASTER_KEY,
        },
      },
      s3Env,
      createExecutionContext(),
    );
    return { status: res.status, body: await res.json() };
  };

  beforeEach(async () => {
    // 差し替えを外し、設定から S3StorageProvider を作らせる
    setFileStorageFactory();
    await setConfig(db, env, "s3_endpoint", "https://s3.example.com");
    await setConfig(db, env, "s3_bucket", "files");
    await setConfig(db, env, "s3_region", "auto");
  });

  it("行の storageKey に対する署名付きの DELETE を送り、行を空欄にする", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 204 }));

    expect(await removeFromS3()).toEqual(OK);

    expect(fetchMock).toHaveBeenCalledOnce();
    const request = fetchMock.mock.calls[0]![0] as Request;
    expect(request.method).toBe("DELETE");
    expect(request.url).toBe(`https://s3.example.com/files/${NAME}`);
    expect(request.headers.get("Authorization")).toMatch(/^AWS4-HMAC-SHA256 /);
    expect(names()[0]).toBe("");
  });

  it("S3 が拒否すれば 153 とし、行を変更しない", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("raw-response", { status: 403 }),
    );

    expect(await removeFromS3()).toEqual(FAILED);
    expect(names()).toEqual(ALL_NAMES);
    expect(await cachedIds()).toEqual(ALL_IDS);
    expect(log.mock.calls.join()).not.toMatch(/raw-response|dummy-secret/);
  });
});

describe("認証", () => {
  it.each([
    ["無い", {}, "master key required"],
    ["誤っている", { "X-Parse-Master-Key": "wrong" }, "unauthorized"],
  ])("マスターキーが%sなら 403 / 119", async (_, headers, error) => {
    expect(await remove(NAME, headers)).toEqual({
      status: 403,
      body: { code: 119, error },
    });
    await expectNothingDeleted();
  });

  it("有効なセッションだけでは削除できない", async () => {
    const { token } = await createSession(db, {
      userObjectId: "alice00001",
      ttlSeconds: 60,
    });

    expect(
      await remove(NAME, { "X-Parse-Session-Token": token }),
    ).toMatchObject({ status: 403, body: { code: 119 } });
    await expectNothingDeleted();
  });
});

describe("対象が無い", () => {
  it.each([
    ["未知の名前", "unknown.png"],
    ["objectId", "file000001"],
    ["大文字と小文字が違う名前", NAME.toUpperCase()],
  ])("%sは 153", async (_, fileName) => {
    expect(await remove(fileName)).toEqual(NOT_FOUND);
    await expectNothingDeleted();
  });

  it("再削除は 153", async () => {
    await remove(NAME);

    expect(await remove(NAME)).toEqual(NOT_FOUND);
  });

  it("行がキャッシュにだけ残っていれば、キャッシュから除いて成功とする", async () => {
    fake.cells("_Files")[2]?.fill("");

    expect(await remove(NAME)).toEqual(OK);
    expect(await cachedIds()).toEqual(ALL_IDS.slice(1));
    expect(await remove(NAME)).toEqual(NOT_FOUND);
  });
});

describe("失敗", () => {
  it("ストレージから消せなければ 153 とし、行を変更しない", async () => {
    vi.spyOn(storages.s3, "delete").mockRejectedValue(
      new Error("secret detail"),
    );

    expect(await remove(NAME)).toEqual(FAILED);
    await expectNothingDeleted();
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls.join()).not.toContain("secret");
  });

  it("行を空欄にできなければ 153 とし、再送で削除できる", async () => {
    fake.client.clearValues.mockRejectedValueOnce(
      new SheetsApiError("server_error", 503),
    );

    expect(await remove(NAME)).toEqual(FAILED);
    expect(storages.s3.files.has(NAME)).toBe(false);
    expect(names()).toEqual(ALL_NAMES);
    expect(await cachedIds()).toEqual(ALL_IDS);

    expect(await remove(NAME)).toEqual(OK);
    expect(names()[0]).toBe("");
  });

  it.each([
    ["provider が未知", BROKEN],
    ["storageKey が無い", NO_KEY],
    ["storageKey がハッシュ名でない", BAD_KEY],
  ])("行の %s なら 153 とし、何も消さない", async (_, fileName) => {
    expect(await remove(fileName)).toEqual({
      status: 400,
      body: { code: 153, error: "Invalid file record." },
    });
    await expectNothingDeleted();
  });

  it("保存先の設定が不足していれば、内部エラーにする", async () => {
    setFileStorageFactory(() => {
      throw new StorageError("not_configured");
    });

    expect(await remove(NAME)).toMatchObject({
      status: 500,
      body: { code: 1 },
    });
    await expectNothingDeleted();
  });
});
