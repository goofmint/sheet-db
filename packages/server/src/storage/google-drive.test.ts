import { afterEach, describe, expect, it, vi } from "vitest";
import { errorKindOf } from "../google/error-kind.ts";
import { GoogleAuthError, type GoogleAuthErrorCode } from "../google/index.ts";
import {
  createStorageProviderFromConfig,
  GoogleDriveStorageProvider,
  StorageError,
  type StorageBody,
  type StorageConfig,
  type StorageEnv,
} from "./index.ts";

const KEY = `${"0a".repeat(32)}.png`;
const API = "https://www.googleapis.com/drive/v3/files";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
const SESSION = `${UPLOAD}?uploadType=resumable&upload_id=dummy-session`;
const bytes = Uint8Array.of(1, 2, 3);
const options = { contentType: "image/png", size: 3 };

type Reply = Response | Error;

const ok = (body: unknown = {}) => Response.json(body);
const session = () => new Response(null, { headers: { Location: SESSION } });
const failure = (status: number, reason = "dummyReason") =>
  Response.json(
    { error: { code: status, message: KEY, errors: [{ reason }] } },
    { status },
  );
const uploaded = () => [session(), ok({ id: "file-1" }), ok()];

const streamOf = (...chunks: Uint8Array[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });

/** 応答を順に返す Drive の代わり。用意した数を超えて呼ばれたら失敗する。 */
function setup(...replies: Reply[]) {
  const sent: { request: Request; body: Uint8Array }[] = [];
  const sleep = vi.fn<(ms: number) => Promise<void>>(() => Promise.resolve());
  let generation = 1;
  const tokenProvider = {
    getAccessToken: vi.fn(() => Promise.resolve(`dummy-token-${generation}`)),
    invalidate: vi.fn(() => {
      generation += 1;
    }),
  };
  const storage = new GoogleDriveStorageProvider({
    folderId: "folder-1",
    getTokenProvider: () => Promise.resolve(tokenProvider),
    fetch: async (url, init) => {
      const request = new Request(url, init);
      const body = new Uint8Array(await request.arrayBuffer());
      sent.push({ request, body });
      const reply = replies.shift();
      if (!reply) throw new Error("想定外の fetch 呼び出し");
      if (reply instanceof Error) throw reply;
      return reply;
    },
    sleep,
    random: () => 0,
  });

  /** n 番目に送った要求の内容 */
  const at = (n: number) => {
    const { request, body } = sent[n]!;
    const url = new URL(request.url);
    return {
      method: request.method,
      url: url.origin + url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: request.headers,
      json: () => JSON.parse(new TextDecoder().decode(body)) as unknown,
    };
  };
  const calls = () => sent.map((_, n) => `${at(n).method} ${at(n).url}`);
  return { storage, sent, at, calls, sleep, tokenProvider };
}

async function catchError(promise: Promise<unknown>) {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(error instanceof StorageError)) {
    throw new Error("StorageError が発生しませんでした");
  }
  return error;
}

describe("GoogleDriveStorageProvider.put", () => {
  it.each<[string, () => StorageBody]>([
    ["Uint8Array", () => bytes],
    ["ArrayBuffer", () => bytes.slice().buffer],
    ["ReadableStream", () => streamOf(bytes.slice(0, 1), bytes.slice(1))],
  ])("%s の本文をフォルダに保存して公開する", async (_, body) => {
    const { storage, sent, at, calls } = setup(...uploaded());

    expect(await storage.put(KEY, body(), options)).toEqual({
      url: "https://drive.google.com/uc?id=file-1",
    });

    expect(calls()).toEqual([
      `POST ${UPLOAD}`,
      `PUT ${UPLOAD}`,
      `POST ${API}/file-1/permissions`,
    ]);
    const start = at(0);
    expect(start.query).toEqual({
      uploadType: "resumable",
      fields: "id",
      supportsAllDrives: "true",
    });
    expect(start.headers.get("Authorization")).toBe("Bearer dummy-token-1");
    expect(start.headers.get("X-Upload-Content-Type")).toBe("image/png");
    expect(start.headers.get("X-Upload-Content-Length")).toBe("3");
    expect(start.json()).toEqual({ name: KEY, parents: ["folder-1"] });

    expect(sent[1]!.request.url).toBe(SESSION);
    expect(at(1).headers.get("Authorization")).toBeNull();
    expect(at(1).headers.get("Content-Type")).toBe("image/png");
    expect(sent[1]!.body).toEqual(bytes);

    expect(at(2).query).toEqual({ supportsAllDrives: "true" });
    expect(at(2).json()).toEqual({ role: "reader", type: "anyone" });
  });

  it("空のファイルを送れる", async () => {
    const { storage, sent } = setup(...uploaded());

    await storage.put(KEY, streamOf(), { ...options, size: 0 });

    expect(sent[1]!.body).toHaveLength(0);
  });

  it.each<[string, () => StorageBody, number]>([
    ["バイト列", () => bytes, 4],
    ["短いストリーム", () => streamOf(bytes), 4],
    ["長いストリーム", () => streamOf(bytes), 2],
    ["空のはずのストリーム", () => streamOf(bytes), 0],
  ])("size と長さが異なる本文を拒否する: %s", async (_, body, size) => {
    const { storage } = setup(...uploaded());

    const error = await catchError(
      storage.put(KEY, body(), { ...options, size }),
    );

    expect(error.code).toBe("size_mismatch");
  });

  it("ハッシュ名でないキーは送らずに拒否する", async () => {
    const { storage, sent } = setup();

    const put = await catchError(storage.put("a' or 'b", bytes, options));
    const del = await catchError(storage.delete("a' or 'b"));

    expect([put.code, del.code]).toEqual(["invalid_key", "invalid_key"]);
    expect(sent).toHaveLength(0);
  });

  it.each<[string, Reply, string, number | undefined]>([
    ["5xx", failure(503), "unavailable", 503],
    ["4xx", failure(400), "request_rejected", 400],
    ["通信エラー", new Error(SESSION), "network_error", undefined],
    ["ID の無い応答", ok(), "unavailable", undefined],
    ["JSON でない応答", new Response("<html>"), "unavailable", undefined],
  ])("本文の転送は再試行しない: %s", async (_, reply, code, status) => {
    const { storage, sent } = setup(session(), reply);

    const error = await catchError(storage.put(KEY, bytes, options));

    expect(error).toMatchObject({ code, status });
    expect(error.cause).toBeUndefined();
    expect(error.message).not.toContain("dummy-session");
    expect(sent).toHaveLength(2);
  });

  it("応答の本文が途切れたら network_error にする", async () => {
    const broken = new Response(
      new ReadableStream({
        pull(controller) {
          controller.error(new Error("切断"));
        },
      }),
    );
    const { storage } = setup(session(), broken);

    const error = await catchError(storage.put(KEY, bytes, options));

    expect(error.code).toBe("network_error");
  });

  it("アップロード先が返らなければ unavailable にする", async () => {
    const { storage } = setup(ok());

    const error = await catchError(storage.put(KEY, bytes, options));

    expect(error.code).toBe("unavailable");
  });

  it("アップロード先を確保できなければ、本文の読み取りを取り消す", async () => {
    const { storage } = setup(failure(403));
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel });

    const error = await catchError(storage.put(KEY, body, options));

    expect(error).toMatchObject({ code: "request_rejected", status: 403 });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["成功", new Response(null, { status: 204 })],
    ["失敗", failure(403)],
  ])(
    "公開できなければファイルを削除し、元のエラーを返す: 削除が%s",
    async (_, reply) => {
      const { storage, calls } = setup(
        session(),
        ok({ id: "file-1" }),
        failure(400),
        reply,
      );

      const error = await catchError(storage.put(KEY, bytes, options));

      expect(error).toMatchObject({ code: "request_rejected", status: 400 });
      expect(calls().at(-1)).toBe(`DELETE ${API}/file-1`);
    },
  );
});

describe("GoogleDriveStorageProvider.delete", () => {
  it("フォルダ内の同名のファイルを、全ページから探して削除する", async () => {
    const { storage, at, calls } = setup(
      ok({ files: [{ id: "a" }], nextPageToken: "page-2" }),
      ok({ files: [{ id: "b" }] }),
      new Response(null, { status: 204 }),
      new Response(null, { status: 204 }),
    );

    await storage.delete(KEY);

    expect(calls()).toEqual([
      `GET ${API}`,
      `GET ${API}`,
      `DELETE ${API}/a`,
      `DELETE ${API}/b`,
    ]);
    expect(at(0).query).toEqual({
      q: `name = '${KEY}' and 'folder-1' in parents`,
      fields: "nextPageToken,files(id)",
      includeItemsFromAllDrives: "true",
      supportsAllDrives: "true",
    });
    expect(at(1).query.pageToken).toBe("page-2");
  });

  it("見つからなければ成功として扱う", async () => {
    const { storage, sent } = setup(ok({ files: [] }));

    await storage.delete(KEY);

    expect(sent).toHaveLength(1);
  });

  it("削除が 404 でも成功として扱う", async () => {
    const { storage, sent } = setup(ok({ files: [{ id: "a" }] }), failure(404));

    await storage.delete(KEY);

    expect(sent).toHaveLength(2);
  });

  it("検索に出ないファイルも、このインスタンスで保存したものはすべて削除する", async () => {
    const deleted = () => new Response(null, { status: 204 });
    const { storage, calls } = setup(
      ...uploaded(),
      session(),
      ok({ id: "file-2" }),
      ok(),
      ok({ files: [{ id: "file-1" }] }),
      deleted(),
      deleted(),
      ok({ files: [] }),
    );
    await storage.put(KEY, bytes, options);
    await storage.put(KEY, bytes, options);

    await storage.delete(KEY);
    await storage.delete(KEY);

    expect(calls().slice(6)).toEqual([
      `GET ${API}`,
      `DELETE ${API}/file-1`,
      `DELETE ${API}/file-2`,
      `GET ${API}`,
    ]);
  });

  it("権限が無ければ request_rejected にする", async () => {
    const { storage } = setup(
      ok({ files: [{ id: "a" }] }),
      failure(403, "insufficientFilePermissions"),
    );

    const error = await catchError(storage.delete(KEY));

    expect(error).toMatchObject({
      code: "request_rejected",
      status: 403,
      reason: "insufficientFilePermissions",
    });
    expect(error.message).not.toContain(KEY);
  });

  it("一時的な失敗は間隔を延ばして再試行する", async () => {
    const { storage, sleep } = setup(
      failure(503),
      new Error("切断"),
      failure(403, "userRateLimitExceeded"),
      ok({ files: [] }),
    );

    await storage.delete(KEY);

    expect(sleep.mock.calls).toEqual([[500], [1000], [2000]]);
  });

  it("再試行を使い切ったら unavailable にする", async () => {
    const { storage, sent } = setup(
      ...Array.from({ length: 4 }, () => failure(429)),
    );

    const error = await catchError(storage.delete(KEY));

    expect(error).toMatchObject({ code: "unavailable", status: 429 });
    expect(sent).toHaveLength(4);
  });

  it("401 ならトークンを取り直して 1 回だけ再試行する", async () => {
    const { storage, at, sleep, tokenProvider } = setup(
      failure(401),
      failure(401),
    );

    const error = await catchError(storage.delete(KEY));

    expect(error).toMatchObject({ code: "request_rejected", status: 401 });
    expect(at(1).headers.get("Authorization")).toBe("Bearer dummy-token-2");
    expect(tokenProvider.invalidate).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it.each<[GoogleAuthErrorCode, string, string]>([
    ["refresh_token_revoked", "request_rejected", "(google_refresh_token)"],
    [
      "token_request_rejected",
      "request_rejected",
      "(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET)",
    ],
    ["token_endpoint_unavailable", "network_error", ""],
    ["invalid_token_response", "unavailable", ""],
  ])("認証の失敗 %s を %s にする", async (authCode, code, detail) => {
    const { storage, tokenProvider } = setup();
    tokenProvider.getAccessToken.mockRejectedValue(
      new GoogleAuthError(authCode),
    );

    const error = await catchError(storage.delete(KEY));

    expect(error.code).toBe(code);
    expect(error.message).toContain(detail);
  });

  it.each([
    [429, "unavailable", "quota"],
    [503, "unavailable", "unavailable"],
    [undefined, "network_error", "network"],
  ])(
    "トークンエンドポイントの失敗 %s は %s（%s）に分類する",
    async (status, code, kind) => {
      const { storage, tokenProvider } = setup();
      tokenProvider.getAccessToken.mockRejectedValue(
        new GoogleAuthError("token_endpoint_unavailable", undefined, status),
      );

      const error = await catchError(storage.delete(KEY));

      expect(error).toMatchObject({ code, status });
      expect(errorKindOf(error)).toBe(kind);
    },
  );

  it("認証以外の想定外の例外はそのまま投げる", async () => {
    const { storage, tokenProvider } = setup();
    const unexpected = new TypeError("想定外");
    tokenProvider.getAccessToken.mockRejectedValue(unexpected);

    await expect(storage.delete(KEY)).rejects.toBe(unexpected);
  });
});

describe("GoogleDriveStorageProvider.publicUrl", () => {
  it("ファイル ID から URL を作り、キーは拒否する", () => {
    const { storage } = setup();

    expect(storage.publicUrl("abc_-1")).toBe(
      "https://drive.google.com/uc?id=abc_-1",
    );
    expect(() => storage.publicUrl(KEY)).toThrow(StorageError);
  });
});

describe("createStorageProviderFromConfig（google_drive）", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const config: StorageConfig = {
    storage_provider: "google_drive",
    google_drive_folder_id: "folder-1",
    google_refresh_token: "dummy-refresh",
  };
  const env: StorageEnv = {
    GOOGLE_CLIENT_ID: "dummy-client-id",
    GOOGLE_CLIENT_SECRET: "dummy-client-secret",
  };

  it("設定のリフレッシュトークンで認証し、一時的な失敗は待って再試行する", async () => {
    vi.useFakeTimers();
    const replies = [
      ok({ access_token: "dummy-access", expires_in: 3600 }),
      failure(503),
      ok({ files: [] }),
    ];
    const fetchFn = vi.fn<typeof fetch>(() =>
      Promise.resolve(replies.shift()!),
    );
    vi.stubGlobal("fetch", fetchFn);
    const storage = createStorageProviderFromConfig(config, env);
    expect(storage).toBeInstanceOf(GoogleDriveStorageProvider);

    const deleted = storage.delete(KEY);
    await vi.runAllTimersAsync();
    await deleted;

    const token = fetchFn.mock.calls[0]![1]?.body as URLSearchParams;
    expect(token.get("refresh_token")).toBe("dummy-refresh");
    const { headers } = fetchFn.mock.calls[2]![1]!;
    expect(new Headers(headers).get("Authorization")).toBe(
      "Bearer dummy-access",
    );
  });

  it.each<[Partial<StorageConfig>, StorageEnv, string]>([
    [{ google_refresh_token: "r" }, env, "google_drive_folder_id"],
    [
      { google_refresh_token: "r", google_drive_folder_id: "a' or 'b" },
      env,
      "google_drive_folder_id",
    ],
    [
      { google_drive_folder_id: "folder-1" },
      { GOOGLE_CLIENT_ID: "" },
      "google_refresh_token, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET",
    ],
  ])("設定の不足はキー名だけのエラーにする (%#)", (partial, e, keys) => {
    expect(() =>
      createStorageProviderFromConfig(
        { storage_provider: "google_drive", ...partial },
        e,
      ),
    ).toThrow(new StorageError("not_configured", keys));
  });
});
