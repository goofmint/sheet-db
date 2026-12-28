import { describe, expect, it } from "vitest";
import { ValueCodecError } from "../sheets/values.ts";
import { assertOperationTargets, resolveOperations } from "./operations.ts";

const point = { __type: "GeoPoint", latitude: 1, longitude: 2 };
const row = {
  values: { n: 2, text: "x", tags: ["a", { k: 1, j: 2 }] },
  errors: [new ValueCodecError("value is not a valid number", "broken")],
};
const columns = ["n", "text", "tags", "broken", "empty"];
const resolve = (changes: Record<string, unknown>) =>
  resolveOperations(changes, columns, row);

describe("resolveOperations", () => {
  it("操作でない値はそのまま返す", () => {
    const changes = { n: 1, text: null, tags: [1], loc: point };
    expect(resolve(changes)).toEqual(changes);
  });

  it.each([
    ["Increment", { n: { __op: "Increment", amount: 3 } }, { n: 5 }],
    [
      "Increment（値なし）",
      { empty: { __op: "Increment", amount: -1 } },
      { empty: -1 },
    ],
    [
      "Add",
      { tags: { __op: "Add", objects: ["a"] } },
      { tags: ["a", { k: 1, j: 2 }, "a"] },
    ],
    ["Add（値なし）", { empty: { __op: "Add", objects: [1] } }, { empty: [1] }],
    [
      "AddUnique",
      { tags: { __op: "AddUnique", objects: ["a", { j: 2, k: 1 }, "b", "b"] } },
      { tags: ["a", { k: 1, j: 2 }, "b"] },
    ],
    [
      "Remove",
      { tags: { __op: "Remove", objects: [{ j: 2, k: 1 }, "z"] } },
      { tags: ["a"] },
    ],
    ["Delete", { n: { __op: "Delete" } }, { n: null }],
    ["Delete（無いカラム）", { missing: { __op: "Delete" } }, {}],
    [
      "Delete（復号できないセル）",
      { broken: { __op: "Delete" } },
      { broken: null },
    ],
  ])("%s を適用する", (_name, changes, expected) => {
    expect(resolve(changes)).toEqual(expected);
  });

  it("日時を保存形式に揃えて比較する", () => {
    const stored = { __type: "Date", iso: "2026-01-01T00:00:00.000Z" };
    const sent = { __type: "Date", iso: "2026-01-01T00:00:00Z" };
    expect(
      resolveOperations(
        { dates: { __op: "AddUnique", objects: [sent] } },
        ["dates"],
        { values: { dates: [stored] }, errors: [] },
      ),
    ).toEqual({ dates: [stored] });
  });

  it("作成では値が無いものとして適用する", () => {
    expect(
      resolveOperations({ n: { __op: "Increment", amount: 1 } }, []),
    ).toEqual({ n: 1 });
  });

  it("Increment は小数と負数を丸めずに計算する", () => {
    const increment = (before: number, amount: number) =>
      resolveOperations({ n: { __op: "Increment", amount } }, ["n"], {
        values: { n: before },
        errors: [],
      }).n;
    expect(increment(1, 0.5)).toBe(1.5);
    expect(increment(1, -2.5)).toBe(-1.5);
    // IEEE 754 の誤差もそのまま残す
    expect(increment(0.1, 0.2)).toBe(0.1 + 0.2);
  });

  it.each([1, -1])("Increment の結果が有限でなければ 111", (sign) => {
    expect(() =>
      resolveOperations(
        { n: { __op: "Increment", amount: sign * 1e308 } },
        ["n"],
        { values: { n: sign * 1e308 }, errors: [] },
      ),
    ).toThrow(expect.objectContaining({ code: 111 }));
  });

  it("Pointer は className と objectId で比較する", () => {
    const pointer = (objectId: string, className = "Post") => ({
      __type: "Pointer",
      className,
      objectId,
    });
    const refs = [pointer("a"), pointer("b"), pointer("a")];
    const current = { values: { refs }, errors: [] };
    const sent = { objectId: "a", className: "Post", __type: "Pointer" };
    const apply = (__op: string, objects: unknown[]) =>
      resolveOperations({ refs: { __op, objects } }, ["refs"], current).refs;

    expect(
      apply("AddUnique", [sent, pointer("a", "Other"), pointer("c")]),
    ).toEqual([...refs, pointer("a", "Other"), pointer("c")]);
    expect(apply("Remove", [sent])).toEqual([pointer("b")]);
  });

  it("配列の要素は型も区別し、null も要素として扱う", () => {
    const current = { values: { tags: [1, "1", null, [1, 2]] }, errors: [] };
    const apply = (__op: string, objects: unknown[]) =>
      resolveOperations({ tags: { __op, objects } }, ["tags"], current).tags;

    expect(apply("AddUnique", [null, true, [2, 1]])).toEqual([
      1,
      "1",
      null,
      [1, 2],
      true,
      [2, 1],
    ]);
    expect(apply("Remove", ["1", null, [1, 2]])).toEqual([1]);
  });

  it("すべての要素を除くと空の配列になる", () => {
    expect(
      resolve({
        tags: { __op: "Remove", objects: ["a", { k: 1, j: 2 }] },
        empty: { __op: "Remove", objects: ["a"] },
      }),
    ).toEqual({ tags: [], empty: [] });
  });

  it("作成では値が無いものとして、どの操作も適用する", () => {
    expect(
      resolveOperations(
        {
          add: { __op: "Add", objects: [1, 1] },
          unique: { __op: "AddUnique", objects: [1, 1] },
          removed: { __op: "Remove", objects: [1] },
          deleted: { __op: "Delete" },
          missing: { __op: "Delete" },
        },
        ["deleted"],
      ),
    ).toEqual({ add: [1, 1], unique: [1], removed: [], deleted: null });
  });

  it("深い入れ子でもスタックを使い切らずに調べる", () => {
    let value: unknown = { __op: "Delete" };
    for (let i = 0; i < 100_000; i++) value = [value];
    expect(() => resolve({ tags: value })).toThrow(
      expect.objectContaining({ code: 111 }),
    );
  });

  it("Relation の操作は、未対応であることを伝える", () => {
    for (const __op of ["AddRelation", "RemoveRelation"]) {
      expect(() => resolve({ likes: { __op, objects: [] } })).toThrow(
        "likes: Relation operations are not supported.",
      );
    }
  });

  it.each([
    [119, { n: { __op: "Batch", ops: [] } }],
    [119, { n: { __op: "toString" } }],
    [111, { n: { __op: 1 } }],
    [111, { n: { __op: null } }],
    [111, { n: { __op: "Increment" } }],
    [111, { n: { __op: "Increment", amount: null } }],
    [111, { n: { __op: "Increment", amount: Infinity } }],
    [111, { tags: { __op: "Increment", amount: 1 } }],
    [111, { tags: { __op: "Add" } }],
    [111, { tags: { __op: "AddUnique", objects: "a" } }],
    [111, { n: { __op: "Remove", objects: [1] } }],
    [111, { broken: { __op: "Add", objects: [1] } }],
    [111, { empty: { a: { __op: "Increment", amount: 1 } } }],
    [111, { empty: [{ a: [{ __op: "Delete" }] }] }],
    [111, { tags: { __op: "Add", objects: [{ __op: "Delete" }] } }],
    [119, { n: { __op: "AddRelation", objects: [] } }],
    [111, { n: { __op: "Increment", amount: "1" } }],
    [111, { text: { __op: "Increment", amount: 1 } }],
    [111, { text: { __op: "Add", objects: [1] } }],
    [111, { broken: { __op: "Increment", amount: 1 } }],
  ])("%i で拒否する: %j", (code, changes) => {
    expect(() => resolve(changes)).toThrow(expect.objectContaining({ code }));
  });
});

describe("assertOperationTargets", () => {
  it.each(["objectId", "createdAt", "updatedAt", "ACL", "_users_read"])(
    "%s への原子操作は 105",
    (field) => {
      expect(() =>
        assertOperationTargets({ [field]: { __op: "Delete" } }),
      ).toThrow(expect.objectContaining({ code: 105 }));
    },
  );

  it("予約フィールドの通常の値と、他のフィールドへの操作は受け付ける", () => {
    expect(() =>
      assertOperationTargets({
        objectId: "a",
        ACL: { "*": { read: true } },
        n: { __op: "Delete" },
      }),
    ).not.toThrow();
  });
});
