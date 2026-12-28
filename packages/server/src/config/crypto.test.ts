import { describe, expect, it } from "vitest";
import { decryptValue, encryptValue } from "./crypto.ts";
import { ConfigError } from "./errors.ts";

const randomB64 = (length: number) =>
  btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(length))));

const key = randomB64(32);

/** Base64 の先頭バイトを 1 ビット反転する。 */
function flip(b64: string): string {
  const raw = atob(b64);
  return btoa(String.fromCharCode(raw.charCodeAt(0) ^ 1) + raw.slice(1));
}

describe("encryptValue / decryptValue", () => {
  it.each(["dummy-token", "", "日本語 🔑", "a".repeat(200_000)])(
    "暗号化した値を復号すると元に戻る (%#)",
    async (plaintext) => {
      const payload = await encryptValue(plaintext, key);

      expect(await decryptValue(payload, key)).toBe(plaintext);
    },
  );

  it("v1:<12 バイトの IV>:<暗号文 + 16 バイトのタグ> 形式で出力する", async () => {
    const [version, iv, ciphertext, ...rest] = (
      await encryptValue("dummy", key)
    ).split(":");

    expect(version).toBe("v1");
    expect(atob(iv!)).toHaveLength(12);
    expect(atob(ciphertext!)).toHaveLength("dummy".length + 16);
    expect(rest).toEqual([]);
  });

  it("同じ平文でも IV と暗号文が毎回変わる", async () => {
    const [a, b] = await Promise.all([
      encryptValue("dummy", key),
      encryptValue("dummy", key),
    ]);

    expect(a.split(":")[1]).not.toBe(b.split(":")[1]);
    expect(a.split(":")[2]).not.toBe(b.split(":")[2]);
  });

  it("IV・暗号文の改ざんと鍵違いを検出し、値を漏らさない", async () => {
    const payload = await encryptValue("dummy-token", key);
    const [v, iv, ciphertext] = payload.split(":") as [string, string, string];

    for (const [p, k] of [
      [`${v}:${flip(iv)}:${ciphertext}`, key],
      [`${v}:${iv}:${flip(ciphertext)}`, key],
      [`${v}:${iv}:`, key],
      [payload, randomB64(32)],
    ] as const) {
      // メッセージを固定値と比較し、値が含まれないことも確かめる
      await expect(decryptValue(p, k)).rejects.toThrow(
        new ConfigError("暗号化された値を復号できません"),
      );
    }
  });

  it.each([
    "",
    "plain-token",
    `v2:${randomB64(12)}:${randomB64(32)}`,
    `v1:${randomB64(12)}:${randomB64(32)}:extra`,
    `v1:${randomB64(16)}:${randomB64(32)}`,
    `v1:***:${randomB64(32)}`,
    `v1:${randomB64(12)}:***`,
  ])("形式が不正な値を拒否する (%#)", async (payload) => {
    await expect(decryptValue(payload, key)).rejects.toThrow(
      new ConfigError("暗号化された値の形式が不正です"),
    );
  });

  it.each(["", "not base64!", randomB64(16), randomB64(33)])(
    "256 ビットでない鍵を拒否する (%#)",
    async (badKey) => {
      const error = new ConfigError(
        "暗号鍵は Base64 で表した 32 バイトの値が必要です",
      );

      await expect(encryptValue("dummy", badKey)).rejects.toThrow(error);
      await expect(decryptValue("v1:a:b", badKey)).rejects.toThrow(error);
    },
  );
});
