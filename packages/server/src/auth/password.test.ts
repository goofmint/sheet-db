import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_PASSWORD_ITERATIONS,
  hashPassword,
  MIN_PASSWORD_ITERATIONS,
  parsePasswordHash,
  PasswordHashError,
  verifyPassword,
} from "./index.ts";

const PASSWORD = "パスワード-example";
const fixedSalt = (length: number) => Uint8Array.from({ length }, (_, i) => i);

// Python の hashlib.pbkdf2_hmac で計算した値。ソルトは 0x00〜0x0f
const VECTOR_DEFAULT =
  "pbkdf2-sha256$100000$AAECAwQFBgcICQoLDA0ODw==$IyB9Q7HWMUebr6nvsHl0gb/mRx4l1uTobHDCNhVo1GM=";
const VECTOR_LEGACY =
  "pbkdf2-sha256$1000$AAECAwQFBgcICQoLDA0ODw==$tp+LXWAeNylGZkd1ae3ubbiq2Qg3/20ZlAUY62A8rJg=";
const [SCHEME, , SALT, HASH] = VECTOR_LEGACY.split("$") as [
  string,
  string,
  string,
  string,
];

afterEach(() => {
  vi.restoreAllMocks();
});

describe("hashPassword", () => {
  it("既定の反復回数は 100,000 以上", () => {
    expect(MIN_PASSWORD_ITERATIONS).toBeGreaterThanOrEqual(100_000);
    expect(DEFAULT_PASSWORD_ITERATIONS).toBeGreaterThanOrEqual(
      MIN_PASSWORD_ITERATIONS,
    );
  });

  it("別実装で計算した値と一致する", async () => {
    await expect(hashPassword(PASSWORD, { random: fixedSalt })).resolves.toBe(
      VECTOR_DEFAULT,
    );
  });

  it("同じパスワードでも毎回異なるハッシュになり、パスワードを含まない", async () => {
    const first = await hashPassword(PASSWORD);
    const second = await hashPassword(PASSWORD);

    expect(first).not.toBe(second);
    expect(parsePasswordHash(first)?.salt).not.toEqual(
      parsePasswordHash(second)?.salt,
    );
    expect(first).not.toContain(PASSWORD);
  });

  it("空のパスワードを拒否する", async () => {
    await expect(hashPassword("")).rejects.toMatchObject({
      name: "ParseError",
      code: 201,
    });
  });

  it.each([MIN_PASSWORD_ITERATIONS - 1, 100_000.5, Number.NaN, 1_000_001])(
    "反復回数 %d を拒否する",
    async (iterations) => {
      await expect(hashPassword(PASSWORD, { iterations })).rejects.toThrow(
        RangeError,
      );
    },
  );

  it("要求と異なる長さを返す乱数源をエラーにする", async () => {
    await expect(
      hashPassword(PASSWORD, { random: () => new Uint8Array(0) }),
    ).rejects.toThrow(RangeError);
  });

  it("鍵導出の失敗を、秘匿値も元のエラーも含めずに伝える", async () => {
    vi.spyOn(crypto.subtle, "deriveBits").mockRejectedValue(
      new Error(`failed: ${PASSWORD}`),
    );

    const error: unknown = await hashPassword(PASSWORD).catch(
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(PasswordHashError);
    expect(String(error)).not.toContain(PASSWORD);
    expect((error as Error).cause).toBeUndefined();
  });
});

describe("verifyPassword", () => {
  it("生成したハッシュを照合できる", async () => {
    const stored = await hashPassword(PASSWORD);

    await expect(verifyPassword(PASSWORD, stored)).resolves.toEqual({
      ok: true,
      needsRehash: false,
    });
  });

  it("反復回数が既定値未満なら再ハッシュを求める", async () => {
    await expect(verifyPassword(PASSWORD, VECTOR_LEGACY)).resolves.toEqual({
      ok: true,
      needsRehash: true,
    });
  });

  it.each(["wrong", "", `${PASSWORD} `])(
    "異なるパスワード %j は失敗する",
    async (password) => {
      await expect(verifyPassword(password, VECTOR_LEGACY)).resolves.toEqual({
        ok: false,
        needsRehash: false,
      });
    },
  );

  it.each([
    ["反復回数", [SCHEME, "1001", SALT, HASH]],
    ["ソルト", [SCHEME, "1000", `B${SALT.slice(1)}`, HASH]],
    ["導出値の先頭", [SCHEME, "1000", SALT, flipFirst(HASH)]],
    ["形式", ["broken"]],
  ])("%s の改変を検出する", async (_, parts) => {
    await expect(verifyPassword(PASSWORD, parts.join("$"))).resolves.toEqual({
      ok: false,
      needsRehash: false,
    });
  });

  it("導出できない保存値は、照合失敗ではなく例外にする", async () => {
    // 本番の Workers は 100,000 回を超える反復回数を拒否する
    vi.spyOn(crypto.subtle, "deriveBits").mockRejectedValue(new Error());

    await expect(
      verifyPassword(PASSWORD, [SCHEME, "100001", SALT, HASH].join("$")),
    ).rejects.toThrow(PasswordHashError);
  });
});

describe("parsePasswordHash", () => {
  it("反復回数・ソルト・導出値を取り出す", () => {
    const parsed = parsePasswordHash(VECTOR_LEGACY);

    expect(parsed?.iterations).toBe(1000);
    expect(parsed?.salt).toEqual(fixedSalt(16));
    expect(parsed?.hash).toHaveLength(32);
  });

  it.each([
    ["空文字列", ""],
    ["識別子違い", ["pbkdf2-sha1", "1000", SALT, HASH].join("$")],
    ["フィールド不足", [SCHEME, "1000", SALT].join("$")],
    ["フィールド過多", `${VECTOR_LEGACY}$`],
    ["反復回数が下限未満", [SCHEME, "999", SALT, HASH].join("$")],
    ["反復回数が上限超過", [SCHEME, "1000001", SALT, HASH].join("$")],
    ["反復回数が整数表記でない", [SCHEME, "1e4", SALT, HASH].join("$")],
    ["反復回数の先頭が 0", [SCHEME, "01000", SALT, HASH].join("$")],
    ["ソルトの長さ違い", [SCHEME, "1000", "AAAA", HASH].join("$")],
    ["導出値の長さ違い", [SCHEME, "1000", SALT, SALT].join("$")],
    ["Base64 でない", [SCHEME, "1000", SALT, "!".repeat(44)].join("$")],
    [
      "パディングなし",
      [SCHEME, "1000", SALT.replace(/=+$/, ""), HASH].join("$"),
    ],
    [
      "正規でない Base64",
      // 末尾の余りビットだけを変えると、デコード結果は同じになる
      [SCHEME, "1000", SALT.replace("w==", "x=="), HASH].join("$"),
    ],
  ])("%s を拒否する", (_, stored) => {
    expect(stored).not.toBe(VECTOR_LEGACY);
    expect(parsePasswordHash(stored)).toBeUndefined();
  });
});

function flipFirst(value: string): string {
  return (value.startsWith("A") ? "B" : "A") + value.slice(1);
}
