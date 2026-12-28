import { describe, expect, it } from "vitest";

import { generateObjectId, isValidObjectId } from "./index.ts";

/** 用意したバイト列を先頭から順に返す乱数源。 */
function sequence(bytes: number[]) {
  const requested: number[] = [];
  let offset = 0;
  const random = (length: number) => {
    requested.push(length);
    const chunk = Uint8Array.from(bytes.slice(offset, offset + length));
    offset += length;
    return chunk;
  };
  return { random, requested };
}

describe("generateObjectId", () => {
  it("10 文字の英数字を重複なく生成する", () => {
    const ids = Array.from({ length: 10_000 }, () => generateObjectId());

    expect(ids.every(isValidObjectId)).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("棄却されない 248 通りのバイトを 62 文字へ均等に割り当てる", () => {
    const counts = new Map<string, number>();
    for (let byte = 0; byte < 248; byte++) {
      const id = generateObjectId((length) =>
        new Uint8Array(length).fill(byte),
      );
      const char = id.charAt(0);
      expect(id).toBe(char.repeat(10));
      counts.set(char, (counts.get(char) ?? 0) + 1);
    }

    expect(counts.size).toBe(62);
    expect([...counts.values()].every((count) => count === 4)).toBe(true);
  });

  it("248 以上のバイトを棄却し、不足分だけ取り直す", () => {
    const { random, requested } = sequence([
      0, 248, 25, 255, 26, 51, 52, 61, 62, 247, 250, 1, 2,
    ]);

    // 1 回目で 2 バイト、2 回目で 1 バイトが棄却される。
    expect(generateObjectId(random)).toBe("AZaz09A9BC");
    expect(requested).toEqual([10, 2, 1]);
  });

  it("要求と異なる長さを返す乱数源をエラーにする", () => {
    expect(() => generateObjectId(() => new Uint8Array(0))).toThrow(RangeError);
  });

  it("乱数取得の失敗を呼び出し元へ伝える", () => {
    expect(() =>
      generateObjectId(() => {
        throw new Error("entropy unavailable");
      }),
    ).toThrow("entropy unavailable");
  });
});

describe("isValidObjectId", () => {
  it("10 文字の英数字を受け付ける", () => {
    expect(isValidObjectId("Ab3dE6gH9z")).toBe(true);
  });

  it.each([
    "",
    "Ab3dE6gH9",
    "Ab3dE6gH9zz",
    "Ab3dE6gH9_",
    "Ab3dE6gH9z\n",
    "Ab3dE6gH9あ",
  ])("%j を拒否する", (value) => {
    expect(isValidObjectId(value)).toBe(false);
  });
});
