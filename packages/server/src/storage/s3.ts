import { AwsClient } from "aws4fetch";
import { StorageError } from "./errors.ts";
import { isHashedFileName } from "./naming.ts";
import type {
  PutOptions,
  StorageBody,
  StorageProvider,
  StoredFile,
} from "./provider.ts";

export interface S3StorageProviderOptions {
  /** S3 互換 API の URL。バケット名は含めない。 */
  endpoint: string;
  bucket: string;
  /** 署名に使うリージョン。R2 では `auto`。 */
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** 配信 URL のベース。省略すると `{endpoint}/{bucket}`。 */
  publicBaseUrl?: string | undefined;
  /** テスト用。 */
  fetch?: (request: Request) => Promise<Response>;
}

const trimSlashes = (url: string) => url.replace(/\/+$/, "");

/**
 * S3 互換 API（Cloudflare R2 / AWS S3 / MinIO など）への保存（設計 §7）。
 *
 * バケットはパス形式（`{endpoint}/{bucket}/{key}`）で指定し、SigV4 で署名する。
 * 本文を溜めずに転送するため、ペイロードは署名に含めない（`UNSIGNED-PAYLOAD`）。
 * ストリームは読み直せないので、失敗しても再試行しない。
 */
export class S3StorageProvider implements StorageProvider {
  readonly #client: AwsClient;
  readonly #bucketUrl: string;
  readonly #publicBaseUrl: string;
  readonly #fetch: (request: Request) => Promise<Response>;

  constructor({
    endpoint,
    bucket,
    region,
    accessKeyId,
    secretAccessKey,
    publicBaseUrl,
    fetch: fetchFn = (request) => fetch(request),
  }: S3StorageProviderOptions) {
    this.#client = new AwsClient({
      accessKeyId,
      secretAccessKey,
      region,
      service: "s3",
    });
    this.#bucketUrl = `${trimSlashes(endpoint)}/${encodeURIComponent(bucket)}`;
    this.#publicBaseUrl = trimSlashes(publicBaseUrl ?? this.#bucketUrl);
    this.#fetch = fetchFn;
  }

  async put(
    key: string,
    body: StorageBody,
    { contentType, size }: PutOptions,
  ): Promise<StoredFile> {
    const url = this.publicUrl(key);
    if (size === 0 && body instanceof ReadableStream) {
      // 長さ 0 の要求は本文を待たずに確定するため、先に終端を確かめる
      await assertEmpty(body);
      body = new Uint8Array();
    }
    const upload = sizedBody(body, size);
    const response = await this.#send(
      key,
      {
        method: "PUT",
        headers: { "Content-Type": contentType },
        body: upload.body,
      },
      upload,
    );
    await discardBody(response);
    if (!response.ok) throw httpError(response.status);
    return { url };
  }

  async delete(key: string): Promise<void> {
    const response = await this.#send(key, { method: "DELETE" });
    if (response.status === 404) {
      // 存在しないキーに 404 を返す実装がある。バケット名や接続先の誤りによる 404 を
      // 成功とすると、ファイルを残したまま `_Files` の行だけが消える
      const text = await response.text().catch(() => {
        throw new StorageError("network_error");
      });
      if (text.includes("<Code>NoSuchKey</Code>")) return;
    } else {
      await discardBody(response);
    }
    if (!response.ok) throw httpError(response.status);
  }

  publicUrl(key: string): string {
    assertKey(key);
    return `${this.#publicBaseUrl}/${key}`;
  }

  async #send(
    key: string,
    init: RequestInit,
    upload?: { readonly mismatched: boolean },
  ): Promise<Response> {
    assertKey(key);
    const request = await this.#client.sign(`${this.#bucketUrl}/${key}`, {
      ...init,
      headers: {
        ...init.headers,
        "X-Amz-Content-Sha256": "UNSIGNED-PAYLOAD",
      },
      // 署名したヘッダーをリダイレクト先に送らない
      redirect: "manual",
    });
    try {
      return await this.#fetch(request);
    } catch {
      // 元の例外は接続先を含みうるため引き継がない
      throw new StorageError(
        upload?.mismatched ? "size_mismatch" : "network_error",
      );
    }
  }
}

/** URL のパスに使うため、`.` や `/` でバケット自体や別のキーを指せないようにする。 */
function assertKey(key: string): void {
  if (!isHashedFileName(key)) throw new StorageError("invalid_key");
}

async function assertEmpty(body: ReadableStream<Uint8Array>): Promise<void> {
  try {
    // 途中で抜けると、残りのストリームは取り消される
    for await (const chunk of body) {
      if (chunk.byteLength > 0) throw new StorageError("size_mismatch");
    }
  } catch (error) {
    throw error instanceof StorageError
      ? error
      : new StorageError("network_error");
  }
}

/**
 * 長さが `size` と一致することを確かめながら送る本文を作る。
 * S3 は `Content-Length` を要求するため、ストリームは `FixedLengthStream` に通す。
 * 宣言した長さを送り終えると保存が確定するので、最後のチャンクは終端を確かめてから送る。
 */
function sizedBody(
  body: StorageBody,
  size: number,
): { body: BodyInit; readonly mismatched: boolean } {
  if (!(body instanceof ReadableStream)) {
    if (body.byteLength !== size) throw new StorageError("size_mismatch");
    return { body, mismatched: false };
  }
  let received = 0;
  let held: Uint8Array | undefined;
  let mismatched = false;
  const fail = () => {
    mismatched = true;
    throw new StorageError("size_mismatch");
  };
  const counter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (chunk.byteLength === 0) return;
      received += chunk.byteLength;
      if (received > size) fail();
      if (held) controller.enqueue(held);
      held = chunk;
    },
    flush(controller) {
      if (received !== size) fail();
      if (held) controller.enqueue(held);
    },
  });
  return {
    body: body.pipeThrough(counter).pipeThrough(new FixedLengthStream(size)),
    get mismatched() {
      return mismatched;
    },
  };
}

/** 読まない本文を破棄する。結果はステータスで決まるため、破棄の失敗は無視する。 */
async function discardBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

function httpError(status: number): StorageError {
  const code =
    status === 429 || status >= 500 ? "unavailable" : "request_rejected";
  return new StorageError(code, undefined, status);
}
