import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";

/** テストの終了時に削除される一時ディレクトリを作る。 */
export async function tempDir(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "sheetdb-cli-"));
  onTestFinished(() => rm(path, { recursive: true, force: true }));
  return path;
}
