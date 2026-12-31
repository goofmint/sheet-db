import { z } from "zod";
import { CliError } from "../errors.ts";
import type { Host } from "../host.ts";

/** サーバーの Parse 互換 API のベースパス（設計 §4.1）。 */
export const PARSE_BASE_PATH = "/parse";

export const POLL_INTERVAL_MS = 3000;
/** セットアップトークンの有効期間（設計 §8.2）と同じ。 */
export const SETUP_TIMEOUT_MS = 30 * 60 * 1000;
/** デプロイ直後は DNS や証明書の反映を待つ必要がある。 */
export const READY_TIMEOUT_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10_000;

export interface SetupServer {
  /** Worker のオリジン。 */
  endpoint: string;
  applicationId: string;
  masterKey: string;
}

// トークンは OS のコマンドに渡す URL に入るため、base64url の文字だけを受け付ける
const tokenSchema = z.object({ token: z.string().regex(/^[\w-]+$/) });
const statusSchema = z.object({ state: z.enum(["pending", "completed"]) });
const parseErrorSchema = z.object({ code: z.number(), error: z.string() });

/**
 * セットアップ用 API を呼ぶ。
 * 通信エラーや、Worker 以外からの応答など、待てば直りうる失敗では `undefined` を返す。
 * Worker が要求を拒否したときは `CliError` を投げる。
 */
async function request<T>(
  host: Host,
  server: SetupServer,
  method: "GET" | "POST",
  path: string,
  schema: z.ZodType<T>,
): Promise<T | undefined> {
  let status: number;
  let body: unknown;
  try {
    const response = await host.fetch(
      `${server.endpoint}${PARSE_BASE_PATH}/_sheetdb/setup/${path}`,
      {
        method,
        headers: {
          "X-Parse-Application-Id": server.applicationId,
          "X-Parse-Master-Key": server.masterKey,
        },
        // リダイレクト先にマスターキーを送らない
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
    status = response.status;
    body = await response.json();
  } catch {
    return undefined;
  }
  if (status >= 200 && status < 300) {
    return schema.safeParse(body).data;
  }
  if (
    status === 429 ||
    status >= 500 ||
    !parseErrorSchema.safeParse(body).success
  ) {
    return undefined;
  }
  throw new CliError(
    status === 403
      ? "Application ID かマスターキーが違うため、セットアップを開始できません。"
      : `Worker がセットアップの要求を拒否しました（HTTP ${status}）。`,
  );
}

/** `attempt` が値を返すまで一定間隔で繰り返す。期限を過ぎたら `undefined` を返す。 */
async function poll<T>(
  host: Host,
  timeoutMs: number,
  attempt: () => Promise<T | undefined>,
): Promise<T | undefined> {
  const deadline = host.now() + timeoutMs;
  for (;;) {
    const value = await attempt();
    if (value !== undefined) {
      return value;
    }
    if (host.now() + POLL_INTERVAL_MS > deadline) {
      return undefined;
    }
    await host.sleep(POLL_INTERVAL_MS);
  }
}

/** セットアップトークンを発行し、ブラウザで開く URL を返す。 */
export async function issueSetupUrl(
  host: Host,
  server: SetupServer,
): Promise<string> {
  const issued = await poll(host, READY_TIMEOUT_MS, () =>
    request(host, server, "POST", "token", tokenSchema),
  );
  if (issued === undefined) {
    throw new CliError(
      `${server.endpoint} から正しい応答がありません。DNS の反映などを待ってから、もう一度 sheetdb init を実行してください。`,
    );
  }
  return `${server.endpoint}/setup?token=${issued.token}`;
}

/** ブラウザでのセットアップが完了するまで待つ。 */
export async function waitForCompletion(
  host: Host,
  server: SetupServer,
): Promise<void> {
  const completed = await poll(host, SETUP_TIMEOUT_MS, async () => {
    const status = await request(host, server, "GET", "status", statusSchema);
    return status?.state === "completed" ? true : undefined;
  });
  if (completed === undefined) {
    throw new CliError(
      "30 分以内に Google 連携が完了しませんでした。もう一度 sheetdb init を実行してください。",
    );
  }
}
