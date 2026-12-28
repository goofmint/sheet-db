import { describe, expect, it } from "vitest";
import { base64Bytes, base64BytesOf, toBase64 } from "./base64.ts";

describe("base64", () => {
  it("パディング付きの標準 Base64 に変換し、元に戻せる", () => {
    const bytes = Uint8Array.of(0, 251, 255, 1);

    expect(toBase64(bytes)).toBe("APv/AQ==");
    expect(base64Bytes.parse("APv/AQ==")).toEqual(bytes);
  });

  it.each(["APv_AQ==", "APv/AQ", "あ"])("%j を拒否する", (value) => {
    expect(base64Bytes.safeParse(value).success).toBe(false);
  });

  it("デコード後の長さを検証する", () => {
    expect(base64BytesOf(4).safeParse("APv/AQ==").success).toBe(true);
    expect(base64BytesOf(3).safeParse("APv/AQ==").success).toBe(false);
  });
});
