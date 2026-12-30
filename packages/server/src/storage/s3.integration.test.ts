import { env } from "cloudflare:workers";
import { AwsClient } from "aws4fetch";
import { describe, expect, it } from "vitest";
import {
  hashedFileName,
  S3StorageProvider,
  type S3StorageProviderOptions,
} from "./index.ts";

/**
 * 実際の S3 互換サーバーに対するテスト。環境変数 `S3_TEST_*`（設計 §9）を
 * 指定したときだけ実行する。
 */
const target = env.S3_TEST;

/** テストの登録時に評価されるのを避けるため、実行時に作る。 */
function createStorage(overrides: Partial<S3StorageProviderOptions> = {}) {
  if (!target) throw new Error("S3_TEST_ENDPOINT が指定されていません");
  return new S3StorageProvider({ ...target, ...overrides });
}

/**
 * 署名付きの HEAD でキーの有無を調べる。匿名の応答では、権限不足や障害と区別できない。
 * 鍵に一覧の権限（`s3:ListBucket`）が無いと、AWS S3 は無いキーに 403 を返す。
 */
async function exists(key: string): Promise<boolean> {
  if (!target) throw new Error("S3_TEST_ENDPOINT が指定されていません");
  const { region, accessKeyId, secretAccessKey } = target;
  const client = new AwsClient({
    accessKeyId,
    secretAccessKey,
    region,
    service: "s3",
  });
  // 公開 URL を外すと、保存先と同じ API の URL になる
  const url = createStorage({ publicBaseUrl: undefined }).publicUrl(key);
  const { status } = await client.fetch(url, {
    method: "HEAD",
  });
  if (status !== 200 && status !== 404) {
    throw new Error(`キーの有無を確認できません (${String(status)})`);
  }
  return status === 200;
}

describe.skipIf(!target)("S3 互換サーバーとの結合", () => {
  const contentType = "text/plain";

  it.each([0, 5, 6 * 1024 * 1024])(
    "%i バイトのストリームを保存し、配信 URL から取得して削除する",
    async (size) => {
      const storage = createStorage();
      const key = await hashedFileName("abcDEF1234", "結合テスト.txt");
      const content = new Uint8Array(size).fill(97);
      try {
        const { url } = await storage.put(key, new Blob([content]).stream(), {
          contentType,
          size,
        });

        expect(await exists(key)).toBe(true);
        const response = await fetch(url);
        expect(response.status).toBe(200);
        expect(response.headers.get("Content-Type")).toBe(contentType);
        const received = new Uint8Array(await response.arrayBuffer());
        expect(received.length).toBe(size);
        expect(received.every((b) => b === 97)).toBe(true);
      } finally {
        await storage.delete(key);
      }
      await storage.delete(key);
      expect(await exists(key)).toBe(false);
    },
  );

  it("長さが宣言と異なるストリームは保存されない", async () => {
    const storage = createStorage();
    const key = await hashedFileName("abcDEF1234", "a.txt");

    await expect(
      storage.put(key, new Blob(["abc"]).stream(), { contentType, size: 4 }),
    ).rejects.toMatchObject({ code: "size_mismatch" });
    expect(await exists(key)).toBe(false);
  });

  it("鍵が誤っていれば request_rejected になる", async () => {
    const storage = createStorage({ secretAccessKey: "wrong-secret" });
    const key = await hashedFileName("abcDEF1234", "a.txt");

    await expect(
      storage.put(key, new Blob(["abc"]).stream(), { contentType, size: 3 }),
    ).rejects.toMatchObject({ code: "request_rejected", status: 403 });
  });
});
