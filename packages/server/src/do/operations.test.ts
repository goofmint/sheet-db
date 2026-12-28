import { describe, expect, it } from "vitest";
import { ValueCodecError } from "../sheets/values.ts";
import { resolveOperations } from "./operations.ts";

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

  it.each([
    [119, { n: { __op: "AddRelation", objects: [] } }],
    [111, { n: { __op: "Increment", amount: "1" } }],
    [111, { text: { __op: "Increment", amount: 1 } }],
    [111, { text: { __op: "Add", objects: [1] } }],
    [111, { broken: { __op: "Increment", amount: 1 } }],
  ])("%i で拒否する: %j", (code, changes) => {
    expect(() => resolve(changes)).toThrow(expect.objectContaining({ code }));
  });
});
