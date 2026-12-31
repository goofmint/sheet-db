import { z } from "zod";
import type { GoogleTokenProvider } from "../google/index.ts";
import { discardBody } from "../storage/body.ts";

const FILES_URL = "https://www.googleapis.com/drive/v3/files";
const REQUEST_TIMEOUT_MS = 10_000;

const writableFolderSchema = z.object({
  mimeType: z.literal("application/vnd.google-apps.folder"),
  trashed: z.literal(false),
  capabilities: z.object({ canAddChildren: z.literal(true) }),
});

/** Drive API から判定できる応答を得られなかったことを表す。トークンや応答本文は含めない。 */
export class DriveUnavailableError extends Error {
  override readonly name = "DriveUnavailableError";

  constructor() {
    super("Google Drive API を利用できません");
  }
}

async function fetchFolder(accessToken: string, folderId: string) {
  const query = new URLSearchParams({
    fields: "mimeType,trashed,capabilities/canAddChildren",
    supportsAllDrives: "true",
  });
  try {
    const response = await fetch(
      `${FILES_URL}/${encodeURIComponent(folderId)}?${query.toString()}`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
    // 失敗の応答は状態コードだけで判定する。成功の本文が途中で切れたら、使えないフォルダと区別する
    if (!response.ok) {
      await discardBody(response);
      return { response };
    }
    const body: unknown = await response.json();
    return { response, body };
  } catch {
    throw new DriveUnavailableError();
  }
}

/**
 * アプリがファイルを追加できるフォルダかを返す。見えないファイルやゴミ箱のフォルダは false。
 * 401 はトークンを取り直して 1 回だけ再試行する。
 */
export async function isWritableFolder(
  tokenProvider: GoogleTokenProvider,
  folderId: string,
): Promise<boolean> {
  let result = await fetchFolder(
    await tokenProvider.getAccessToken(),
    folderId,
  );
  if (result.response.status === 401) {
    tokenProvider.invalidate();
    result = await fetchFolder(await tokenProvider.getAccessToken(), folderId);
  }
  const { response, body } = result;
  if (response.status === 404) return false;
  if (!response.ok) throw new DriveUnavailableError();
  return writableFolderSchema.safeParse(body).success;
}
