import { describe, expect, it } from "vitest";
import { outputTail } from "./command-output.ts";

describe("outputTail", () => {
  it("装飾を除き、秘匿値をすべて伏せ字にする", () => {
    expect(outputTail("\u001b[31mbad dummy\u001b[0m dummy\n", "dummy")).toBe(
      "bad *** ***",
    );
  });

  it("末尾の 20 行だけを返す", () => {
    const lines = Array.from({ length: 30 }, (_, index) => `line ${index}`);
    expect(outputTail(lines.join("\n"))).toBe(lines.slice(10).join("\n"));
  });
});
