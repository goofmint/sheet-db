import { describe, expect, it } from "vitest";
import { canonicalJson } from "./canonical-json.ts";

describe("canonicalJson", () => {
  it("入れ子も含めてキーの順序を無視する", () => {
    expect(canonicalJson({ b: [{ y: 1, x: null }], a: 1 })).toBe(
      canonicalJson({ a: 1, b: [{ x: null, y: 1 }] }),
    );
  });

  it("型と配列の順序は区別する", () => {
    expect(canonicalJson("1")).not.toBe(canonicalJson(1));
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
  });
});
