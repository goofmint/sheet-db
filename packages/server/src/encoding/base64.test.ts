import { describe, expect, it } from "vitest";
import {
  base64Bytes,
  base64BytesOf,
  base64UrlBytes,
  toBase64,
  toBase64Url,
} from "./base64.ts";

describe("base64", () => {
  it("パディング付きの標準 Base64 に変換し、元に戻せる", () => {
    const bytes = Uint8Array.of(0, 251, 255, 1);

    expect(toBase64(bytes)).toBe("APv/AQ==");
    expect(base64Bytes.parse("APv/AQ==")).toEqual(bytes);
  });

  it.each(["APv_AQ==", "APv/AQ", "あ"])("%j を拒否する", (value) => {
    expect(base64Bytes.safeParse(value).success).toBe(false);
  });

  it("パディングなしの base64url に変換する", () => {
    expect(toBase64Url(Uint8Array.of(0, 251, 255, 1))).toBe("APv_AQ");
    expect(toBase64Url(Uint8Array.of(251, 239, 190))).toBe("----");
  });

  it("base64url をバイト列に戻し、形式が違えば拒否する", () => {
    const bytes = Uint8Array.of(0, 251, 255, 1);

    expect(base64UrlBytes.parse("APv_AQ")).toEqual(bytes);
    for (const value of ["APv/AQ", "APv_A", "あ"]) {
      expect(base64UrlBytes.safeParse(value).success).toBe(false);
    }
  });

  it("デコード後の長さを検証する", () => {
    expect(base64BytesOf(4).safeParse("APv/AQ==").success).toBe(true);
    expect(base64BytesOf(3).safeParse("APv/AQ==").success).toBe(false);
  });
});
