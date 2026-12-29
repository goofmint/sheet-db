import { z } from "zod";
import type { GoogleTokenProvider } from "../google/index.ts";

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

/** アプリがファイルを追加できるフォルダかを返す。見えないファイルやゴミ箱のフォルダは false。 */
export async function isWritableFolder(
  tokenProvider: GoogleTokenProvider,
  folderId: string,
): Promise<boolean> {
  const query = new URLSearchParams({
    fields: "mimeType,trashed,capabilities/canAddChildren",
    supportsAllDrives: "true",
  });
  const accessToken = await tokenProvider.getAccessToken();
  let response: Response;
  let body: unknown;
  try {
    response = await fetch(
      `${FILES_URL}/${encodeURIComponent(folderId)}?${query.toString()}`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
    body = await response.json().catch(() => undefined);
  } catch {
    throw new DriveUnavailableError();
  }
  if (response.status === 404) return false;
  if (!response.ok) throw new DriveUnavailableError();
  return writableFolderSchema.safeParse(body).success;
}
