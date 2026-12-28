import { describe, expect, it } from "vitest";
import { MemoryStorageProvider, StorageError } from "./index.ts";

const bytes = Uint8Array.of(1, 2, 3);
const options = { contentType: "image/png", size: 3 };

describe("MemoryStorageProvider", () => {
  it.each([
    ["Uint8Array", () => bytes],
    ["ArrayBuffer", () => bytes.slice().buffer],
    ["ReadableStream", () => new Blob([bytes]).stream()],
  ])("%s の本文を保存し、配信 URL を返す", async (_, body) => {
    const storage = new MemoryStorageProvider();

    expect(await storage.put("a.png", body(), options)).toEqual({
      url: "https://files.example.com/a.png",
    });
    expect(storage.publicUrl("a.png")).toBe("https://files.example.com/a.png");
    expect(storage.files.get("a.png")).toEqual({
      bytes,
      contentType: "image/png",
    });
  });

  it("本文の長さが size と異なれば保存しない", async () => {
    const storage = new MemoryStorageProvider();

    await expect(
      storage.put("a.png", bytes, { ...options, size: 4 }),
    ).rejects.toThrow(new StorageError("size_mismatch"));
    expect(storage.files.size).toBe(0);
  });

  it("削除は、存在しないファイルでも成功する", async () => {
    const storage = new MemoryStorageProvider("https://cdn.example.com");
    await storage.put("a.png", bytes, options);

    await storage.delete("a.png");
    await storage.delete("a.png");

    expect(storage.files.size).toBe(0);
  });
});
