import { z } from "zod";
import { googleReasonSchema } from "../google/error-kind.ts";
import { GoogleAuthError, type GoogleTokenProvider } from "../google/index.ts";
import { discardBody, sizedBody } from "./body.ts";
import { StorageError } from "./errors.ts";
import { isHashedFileName } from "./naming.ts";
import type {
  PutOptions,
  StorageBody,
  StorageProvider,
  StoredFile,
} from "./provider.ts";

const FILES_URL = "https://www.googleapis.com/drive/v3/files";
const UPLOAD_URL = "https://www.googleapis.com/upload/drive/v3/files";
const REQUEST_TIMEOUT_MS = 30_000;
/** 本文の転送の期限。クライアントからの受信に合わせて進むため、長めに取る。 */
const UPLOAD_TIMEOUT_MS = 600_000;
/** 再試行の基準間隔（設計 §5.4 と同じ最大 3 回）。実際にはジッターを加える。 */
const RETRY_DELAYS_MS = [500, 1000, 2000];
/** 403 のうち、429 と同じ一時的なクォータ超過として扱うもの。 */
const QUOTA_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded"]);

const fileSchema = z.object({ id: z.string().min(1) });
const fileListSchema = z.object({
  files: z.array(fileSchema).default([]),
  nextPageToken: z.string().optional(),
});
const errorSchema = z.object({
  error: z.object({
    errors: z.array(z.object({ reason: googleReasonSchema })),
  }),
});

export interface GoogleDriveStorageProviderOptions {
  /** 保存先フォルダの ID。英数字・`_`・`-` だけからなること。 */
  folderId: string;
  /** 操作のたびに呼ぶ。取得済みのトークンは呼び出し先で再利用する。 */
  getTokenProvider: () => Promise<GoogleTokenProvider>;
  /** 以下はテスト用。 */
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  sleep?: (ms: number) => Promise<void>;
  /** ジッター用の乱数（0 以上 1 未満） */
  random?: () => number;
}

interface ApiRequest {
  method: "GET" | "POST" | "DELETE";
  url: string;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  body?: unknown;
}

/**
 * Google Drive API v3 への保存（設計 §7）。
 *
 * キーは Drive 上のファイル名になる。ファイル ID は Drive が割り当てるため、
 * 配信 URL はキーからは組み立てられず、`put()` の戻り値でしか得られない。
 */
export class GoogleDriveStorageProvider implements StorageProvider {
  readonly #folderId: string;
  readonly #getTokenProvider: () => Promise<GoogleTokenProvider>;
  readonly #fetch: (url: string, init: RequestInit) => Promise<Response>;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #random: () => number;
  /** このインスタンスで保存したファイルの ID。検索に反映される前でも削除できる。 */
  readonly #fileIds = new Map<string, Set<string>>();

  constructor({
    folderId,
    getTokenProvider,
    fetch: fetchFn = (url, init) => fetch(url, init),
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    random = Math.random,
  }: GoogleDriveStorageProviderOptions) {
    this.#folderId = folderId;
    this.#getTokenProvider = getTokenProvider;
    this.#fetch = fetchFn;
    this.#sleep = sleep;
    this.#random = random;
  }

  async put(
    key: string,
    body: StorageBody,
    { contentType, size }: PutOptions,
  ): Promise<StoredFile> {
    assertKey(key);
    let sessionUrl: string;
    try {
      // 本文は読み直せないため、再試行できる要求で先にアップロード先を確保する
      sessionUrl = await this.#openSession(key, contentType, size);
    } catch (error) {
      // 送らない本文の送り元を待たせたままにしない
      if (body instanceof ReadableStream) {
        await body.cancel().catch(() => undefined);
      }
      throw error;
    }

    const upload = await sizedBody(body, size);
    let response: Response;
    try {
      // セッション URL 自体が認可を兼ねるため、アクセストークンは送らない
      response = await this.#fetch(sessionUrl, {
        method: "PUT",
        headers: { "Content-Type": contentType },
        body: upload.body,
        redirect: "manual",
        signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
      });
    } catch {
      // 元の例外はセッション URL を含みうるため引き継がない
      throw new StorageError(
        upload.mismatched ? "size_mismatch" : "network_error",
      );
    }
    if (!response.ok) throw await toError(response);
    const { id } = await parseBody(response, fileSchema);

    try {
      const permission = await this.#request({
        method: "POST",
        url: `${fileUrl(id)}/permissions`,
        body: { role: "reader", type: "anyone" },
      });
      await discardBody(permission);
    } catch (error) {
      // 配信できないファイルを残さない。削除の失敗より元の原因を伝える
      await this.#deleteFile(id).catch(() => undefined);
      throw error;
    }
    this.#fileIds.set(key, (this.#fileIds.get(key) ?? new Set()).add(id));
    return { url: this.publicUrl(id) };
  }

  async delete(key: string): Promise<void> {
    assertKey(key);
    const found = await this.#findFiles(key);
    const ids = new Set([...(this.#fileIds.get(key) ?? []), ...found]);
    for (const id of ids) await this.#deleteFile(id);
    this.#fileIds.delete(key);
  }

  /**
   * 配信 URL を組み立てる。他の保存先と違い、引数はキーではなく Drive のファイル ID。
   * キーを渡すと、開けない URL を返す代わりに `invalid_key` にする。
   */
  publicUrl(fileId: string): string {
    if (isHashedFileName(fileId)) throw new StorageError("invalid_key");
    return `https://drive.google.com/uc?id=${encodeURIComponent(fileId)}`;
  }

  /** 再開可能アップロードを開始し、本文の送り先を返す。 */
  async #openSession(
    key: string,
    contentType: string,
    size: number,
  ): Promise<string> {
    const response = await this.#request({
      method: "POST",
      url: UPLOAD_URL,
      query: { uploadType: "resumable", fields: "id" },
      headers: {
        "X-Upload-Content-Type": contentType,
        "X-Upload-Content-Length": String(size),
      },
      body: { name: key, parents: [this.#folderId] },
    });
    await discardBody(response);
    const location = response.headers.get("Location");
    if (!location) throw new StorageError("unavailable");
    return location;
  }

  /**
   * キーと同じ名前のファイルを保存先フォルダから探す。
   * ゴミ箱にあるファイルも URL で開けるため、除外しない。
   */
  async #findFiles(key: string): Promise<string[]> {
    const ids: string[] = [];
    let pageToken: string | undefined;
    do {
      const response = await this.#request({
        method: "GET",
        url: FILES_URL,
        query: {
          // どちらの値も引用符を含まない形式に限っているため、エスケープは要らない
          q: `name = '${key}' and '${this.#folderId}' in parents`,
          fields: "nextPageToken,files(id)",
          includeItemsFromAllDrives: "true",
          ...(pageToken !== undefined && { pageToken }),
        },
      });
      const page = await parseBody(response, fileListSchema);
      ids.push(...page.files.map(({ id }) => id));
      pageToken = page.nextPageToken;
    } while (pageToken !== undefined);
    return ids;
  }

  async #deleteFile(id: string): Promise<void> {
    try {
      const response = await this.#request({
        method: "DELETE",
        url: fileUrl(id),
      });
      await discardBody(response);
    } catch (error) {
      if (error instanceof StorageError && error.status === 404) return;
      throw error;
    }
  }

  /**
   * 本文の転送以外の要求を送り、成功した応答を返す。どれも繰り返して問題ないため、
   * 一時的な失敗は再試行する。401 はトークンを取り直して 1 回だけ再試行する。
   */
  async #request(request: ApiRequest): Promise<Response> {
    const tokenProvider = await this.#getTokenProvider();
    let retries = 0;
    let tokenRenewed = false;
    for (;;) {
      const token = await getAccessToken(tokenProvider);
      const result = await this.#send(request, token);
      if (result instanceof Response) return result;

      if (result.status === 401 && !tokenRenewed) {
        tokenRenewed = true;
        tokenProvider.invalidate();
        continue;
      }
      const delay = RETRY_DELAYS_MS[retries];
      if (result.code === "request_rejected" || delay === undefined) {
        throw result;
      }
      retries += 1;
      await this.#sleep(delay * (1 + this.#random() / 2));
    }
  }

  /** 1 回だけ要求する。失敗は例外にせず値で返す。 */
  async #send(
    { method, url, query, headers, body }: ApiRequest,
    token: string,
  ): Promise<Response | StorageError> {
    // 共有ドライブのフォルダも保存先に選べるようにする
    const search = new URLSearchParams({ supportsAllDrives: "true", ...query });
    try {
      const response = await this.#fetch(`${url}?${search.toString()}`, {
        method,
        headers: {
          ...headers,
          Authorization: `Bearer ${token}`,
          ...(body !== undefined && { "Content-Type": "application/json" }),
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      return response.ok ? response : await toError(response);
    } catch {
      return new StorageError("network_error");
    }
  }
}

const fileUrl = (id: string) => `${FILES_URL}/${encodeURIComponent(id)}`;

function assertKey(key: string): void {
  if (!isHashedFileName(key)) throw new StorageError("invalid_key");
}

/** 認証の失敗を、見直すべき設定が分かる `StorageError` にする。 */
async function getAccessToken(provider: GoogleTokenProvider): Promise<string> {
  try {
    return await provider.getAccessToken();
  } catch (error) {
    if (!(error instanceof GoogleAuthError)) throw error;
    switch (error.code) {
      case "refresh_token_revoked":
        throw new StorageError("request_rejected", "google_refresh_token");
      case "token_request_rejected":
        throw new StorageError(
          "request_rejected",
          "GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET",
        );
      case "token_endpoint_unavailable":
        throw new StorageError(
          error.status === undefined ? "network_error" : "unavailable",
          undefined,
          error.status,
        );
      default:
        throw new StorageError("unavailable");
    }
  }
}

/** 成功応答の本文を読む。途切れたときは `network_error`、解釈できなければ `unavailable`。 */
async function parseBody<T>(
  response: Response,
  schema: z.ZodType<T>,
): Promise<T> {
  const text = await response.text().catch(() => {
    throw new StorageError("network_error");
  });
  const result = schema.safeParse(parseJson(text));
  if (!result.success) throw new StorageError("unavailable");
  return result.data;
}

async function toError(response: Response): Promise<StorageError> {
  const { status } = response;
  const body = parseJson(await response.text().catch(() => ""));
  const errors = errorSchema.safeParse(body).data?.error.errors ?? [];
  const reasons = errors.flatMap(({ reason }) => reason ?? []);
  const quotaReason = reasons.find((reason) => QUOTA_REASONS.has(reason));
  const temporary =
    status === 429 ||
    status >= 500 ||
    (status === 403 && quotaReason !== undefined);
  return new StorageError(
    temporary ? "unavailable" : "request_rejected",
    undefined,
    status,
    quotaReason ?? reasons[0],
  );
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
