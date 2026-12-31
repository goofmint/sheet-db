import { describe, expect, it, vi } from "vitest";
import { errorKindOf } from "../google/error-kind.ts";
import {
  S3StorageProvider,
  StorageError,
  type S3StorageProviderOptions,
  type StorageBody,
} from "./index.ts";

const KEY = `${"0a".repeat(32)}.png`;
const bytes = Uint8Array.of(1, 2, 3);
const options = { contentType: "image/png", size: 3 };

const streamOf = (...chunks: Uint8Array[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });

interface Sent {
  request: Request;
  body: Uint8Array;
}

/** 本文を読み切ってから応答する保存先の代わり。 */
function setup(
  respond: () => Response = () => new Response(null),
  overrides: Partial<S3StorageProviderOptions> = {},
) {
  const sent: Sent[] = [];
  const storage = new S3StorageProvider({
    endpoint: "https://s3.example.com",
    bucket: "files",
    region: "ap-northeast-1",
    accessKeyId: "dummy-id",
    secretAccessKey: "dummy-secret",
    publicBaseUrl: "https://cdn.example.com",
    fetch: async (request) => {
      sent.push({
        request,
        body: new Uint8Array(await request.arrayBuffer()),
      });
      return respond();
    },
    ...overrides,
  });
  return { storage, sent };
}

const catchError = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (e: unknown) => e,
  );

describe("S3StorageProvider", () => {
  it.each<[string, () => StorageBody]>([
    ["Uint8Array", () => bytes],
    ["ArrayBuffer", () => bytes.slice().buffer],
    ["ReadableStream", () => streamOf(bytes.slice(0, 1), bytes.slice(1))],
  ])("%s の本文を署名付きの PUT で送る", async (_, body) => {
    const { storage, sent } = setup();

    expect(await storage.put(KEY, body(), options)).toEqual({
      url: `https://cdn.example.com/${KEY}`,
    });

    expect(sent).toHaveLength(1);
    const { request, body: received } = sent[0]!;
    expect(request.method).toBe("PUT");
    expect(request.url).toBe(`https://s3.example.com/files/${KEY}`);
    expect(request.redirect).toBe("manual");
    expect(request.headers.get("Content-Type")).toBe("image/png");
    expect(request.headers.get("X-Amz-Content-Sha256")).toBe(
      "UNSIGNED-PAYLOAD",
    );
    expect(request.headers.get("X-Amz-Date")).toMatch(/^\d{8}T\d{6}Z$/);
    expect(request.headers.get("Authorization")).toMatch(
      /^AWS4-HMAC-SHA256 Credential=dummy-id\/\d{8}\/ap-northeast-1\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
    );
    expect(received).toEqual(bytes);
  });

  it("空のファイルを送れる", async () => {
    const { storage, sent } = setup();

    await storage.put(KEY, streamOf(), { ...options, size: 0 });

    expect(sent[0]!.body).toHaveLength(0);
  });

  it.each<[string, () => StorageBody, number]>([
    ["バイト列", () => bytes, 4],
    ["短いストリーム", () => streamOf(bytes), 4],
    ["長いストリーム", () => streamOf(bytes), 2],
  ])("size と長さが異なる本文を拒否する: %s", async (_, body, size) => {
    const { storage } = setup();

    expect(
      await catchError(storage.put(KEY, body(), { ...options, size })),
    ).toMatchObject({ name: "StorageError", code: "size_mismatch" });
  });

  it("size が 0 のストリームは、終端を確かめるまで送らない", async () => {
    const { storage, sent } = setup();
    const empty = { ...options, size: 0 };
    const broken = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("disconnected"));
      },
    });

    expect(
      await catchError(
        storage.put(KEY, streamOf(new Uint8Array(), bytes), empty),
      ),
    ).toMatchObject({ code: "size_mismatch" });
    expect(await catchError(storage.put(KEY, broken, empty))).toEqual(
      new StorageError("network_error"),
    );
    expect(sent).toHaveLength(0);
  });

  it("宣言した長さの後に余分なデータが遅れて届いても、本文を送り切らない", async () => {
    let received = 0;
    const { storage } = setup(undefined, {
      fetch: async (request) => {
        for await (const chunk of request.body!) {
          received += (chunk as Uint8Array).byteLength;
        }
        return new Response(null);
      },
    });
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          await new Promise((resolve) => setTimeout(resolve, 10));
          // 2 バイト + 1 バイト（ここで size に達する）+ 空 + 余分な 1 バイト
          const chunk = [bytes.slice(1), bytes.slice(2), bytes.slice(3)][pulls];
          pulls += 1;
          controller.enqueue(chunk ?? bytes.slice(2));
        },
      },
      { highWaterMark: 0 },
    );

    expect(await catchError(storage.put(KEY, body, options))).toMatchObject({
      code: "size_mismatch",
    });
    expect(received).toBeLessThan(3);
  });

  it("署名付きの DELETE を送る", async () => {
    const { storage, sent } = setup(() => new Response(null, { status: 204 }));

    await storage.delete(KEY);

    const { request } = sent[0]!;
    expect(request.method).toBe("DELETE");
    expect(request.url).toBe(`https://s3.example.com/files/${KEY}`);
    expect(request.headers.get("Authorization")).toMatch(/^AWS4-HMAC-SHA256 /);
  });

  it("404 は、キーが無いと確かめられたときだけ削除の成功とする", async () => {
    const respond = (code: string) => () =>
      new Response(`<Error><Code>${code}</Code></Error>`, { status: 404 });

    await expect(
      setup(respond("NoSuchKey")).storage.delete(KEY),
    ).resolves.toBeUndefined();
    for (const other of [
      respond("NoSuchBucket"),
      () => new Response("<html>Not Found</html>", { status: 404 }),
      () => new Response(null, { status: 404 }),
    ]) {
      await expect(setup(other).storage.delete(KEY)).rejects.toMatchObject({
        code: "request_rejected",
        status: 404,
      });
    }
  });

  it("404 の本文を読めなければ、削除の成功とみなさない", async () => {
    const { storage } = setup(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error("disconnected"));
            },
          }),
          { status: 404 },
        ),
    );

    expect(await catchError(storage.delete(KEY))).toEqual(
      new StorageError("network_error"),
    );
  });

  it.each([
    [307, "request_rejected", "invalid_request"],
    [403, "request_rejected", "auth"],
    [429, "unavailable", "quota"],
    [503, "unavailable", "unavailable"],
  ])(
    "HTTP %i は %s（%s）にし、応答の内容を含めない",
    async (status, code, kind) => {
      const { storage } = setup(() => new Response("raw-response", { status }));

      for (const run of [
        () => storage.put(KEY, bytes, options),
        () => storage.delete(KEY),
      ]) {
        const error = await catchError(run());
        expect(error).toBeInstanceOf(StorageError);
        expect(error).toMatchObject({ code, status });
        expect(errorKindOf(error)).toBe(kind);
        expect((error as Error).message).toMatch(
          new RegExp(` \\(${status}\\)$`),
        );
        expect((error as Error).message).not.toContain("raw-response");
        expect((error as Error).cause).toBeUndefined();
      }
    },
  );

  it("応答の本文を破棄できなくても、ステータスで結果を決める", async () => {
    const respond = (status: number) => () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error("disconnected"));
          },
        }),
        { status },
      );
    const failed = setup(respond(503)).storage;

    for (const run of [
      () => failed.put(KEY, bytes, options),
      () => failed.delete(KEY),
    ]) {
      expect(await catchError(run())).toMatchObject({
        code: "unavailable",
        status: 503,
      });
    }
    await expect(
      setup(respond(200)).storage.put(KEY, bytes, options),
    ).resolves.toEqual({ url: `https://cdn.example.com/${KEY}` });
  });

  it("通信エラーは元の例外を引き継がない", async () => {
    const { storage } = setup(() => {
      throw new TypeError("https://s3.example.com");
    });

    const error = await catchError(storage.put(KEY, streamOf(bytes), options));

    expect(error).toEqual(new StorageError("network_error"));
    expect(errorKindOf(error)).toBe("network");
    expect((error as Error).cause).toBeUndefined();
  });

  it.each(["", ".", "..", "a.png", `../${KEY}`, `${KEY}/a`, `${KEY}?acl`])(
    "ハッシュ名でないキー %j では通信しない",
    async (key) => {
      const { storage, sent } = setup();

      expect(await catchError(storage.put(key, bytes, options))).toMatchObject({
        code: "invalid_key",
      });
      expect(await catchError(storage.delete(key))).toMatchObject({
        code: "invalid_key",
      });
      expect(() => storage.publicUrl(key)).toThrow(StorageError);
      expect(sent).toHaveLength(0);
    },
  );

  it("配信 URL は、公開 URL が無ければエンドポイントとバケットから組み立てる", () => {
    expect(
      setup(undefined, {
        endpoint: "https://s3.example.com/",
        publicBaseUrl: undefined,
      }).storage.publicUrl(KEY),
    ).toBe(`https://s3.example.com/files/${KEY}`);
    expect(
      setup(undefined, {
        publicBaseUrl: "https://cdn.example.com/base/",
      }).storage.publicUrl(KEY),
    ).toBe(`https://cdn.example.com/base/${KEY}`);
  });

  it("fetch を省略するとグローバルの fetch を使う", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 204 }));

    await new S3StorageProvider({
      endpoint: "https://s3.example.com",
      bucket: "files",
      region: "auto",
      accessKeyId: "dummy-id",
      secretAccessKey: "dummy-secret",
    }).delete(KEY);

    expect(fetchMock).toHaveBeenCalledOnce();
    fetchMock.mockRestore();
  });
});
