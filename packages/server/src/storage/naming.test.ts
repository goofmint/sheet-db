import { describe, expect, it } from "vitest";
import { hashedFileName, sanitizeOriginalName } from "./index.ts";

const ID = "abcDEF1234";
const sequence = (length: number) => Uint8Array.from({ length }, (_, i) => i);

describe("hashedFileName", () => {
  it("objectId・元の名前・乱数の順に連結した SHA-256 に小文字の拡張子を付ける", async () => {
    // Node の crypto.createHash で独立に計算した値
    expect(await hashedFileName(ID, "写真.PNG", sequence)).toBe(
      "0ee33c897c51dcc2c18fa8585260744788f336ff8412aec378eadb45560e001d.png",
    );
  });

  it.each([
    ["a.tar.gz", ".gz"],
    ["a.JPEG", ".jpeg"],
    ["README", ""],
    [".png", ""],
    ["dir/.png", ""],
    ["dir.d/file", ""],
    ["a.", ""],
    ["a.画像", ""],
    ["a.p-g", ""],
    ["a.png ", ""],
    ["a.abcdefghij", ".abcdefghij"],
    ["a.abcdefghijk", ""],
    ["", ""],
  ])("%j の拡張子は %j になる", async (name, extension) => {
    const hashed = await hashedFileName(ID, name);

    expect(hashed).toMatch(/^[0-9a-f]{64}(\.|$)/);
    expect(hashed.slice(64)).toBe(extension);
  });

  it("objectId・元の名前・乱数のどれが変わっても別の名前になる", async () => {
    const names = await Promise.all([
      hashedFileName(ID, "a.png", sequence),
      hashedFileName("abcDEF1235", "a.png", sequence),
      hashedFileName(ID, "b.png", sequence),
      hashedFileName(ID, "a.png", (length) => new Uint8Array(length)),
      hashedFileName(ID, "a.png"),
      hashedFileName(ID, "a.png"),
    ]);

    expect(new Set(names).size).toBe(names.length);
  });

  it("乱数の長さが足りなければ拒否する", async () => {
    await expect(
      hashedFileName(ID, "a.png", () => new Uint8Array(15)),
    ).rejects.toThrow(RangeError);
  });
});

describe("sanitizeOriginalName", () => {
  it.each([
    ["写真 1.PNG", "写真 1.PNG"],
    ["../../etc/passwd", "....etcpasswd"],
    ["C:\\tmp\\a.txt", "C:tmpa.txt"],
    ["a\r\nb\u0000\u0085.txt", "ab.txt"],
    ["👨‍👩‍👧.png", "👨‍👩‍👧.png"],
    ["a\ud800.png", "a\ufffd.png"],
    ["/", ""],
  ])("%j を %j にする", (name, expected) => {
    expect(sanitizeOriginalName(name)).toBe(expected);
  });

  it("255 文字で切り詰め、サロゲートペアを壊さない", () => {
    expect(sanitizeOriginalName("a".repeat(256))).toBe("a".repeat(255));
    expect(sanitizeOriginalName("🔑".repeat(256))).toBe("🔑".repeat(255));
  });
});
