import { describe, expect, it, vi } from "vitest";

import { nowIso, withCreateTimestamps, withUpdateTimestamp } from "./index.ts";

const NOW = "2026-12-28T01:23:45.000Z";
const clientValues = {
  title: "hello",
  objectId: "clientId00",
  createdAt: "2000-01-01T00:00:00.000Z",
  updatedAt: "2000-01-01T00:00:00.000Z",
};

describe("nowIso", () => {
  it("UTC に変換し、ミリ秒付きで返す", () => {
    expect(nowIso(() => new Date("2026-12-28T10:23:45+09:00"))).toBe(NOW);
  });

  it("省略時は現在時刻を使う", () => {
    const before = Date.now();
    const value = nowIso();
    const after = Date.now();

    expect(value).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Date.parse(value)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(value)).toBeLessThanOrEqual(after);
  });
});

describe("withCreateTimestamps", () => {
  it("クライアントの値を取り除き、同じ時刻を付与する", () => {
    const now = vi.fn(() => new Date(NOW));

    expect(withCreateTimestamps(clientValues, now)).toEqual({
      title: "hello",
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(now).toHaveBeenCalledTimes(1);
  });

  it("入力を変更しない", () => {
    const input = Object.freeze({ ...clientValues });

    withCreateTimestamps(input);

    expect(input).toEqual(clientValues);
  });

  it("時刻の関数を省略しても同じ時刻を付与する", () => {
    const result = withCreateTimestamps({});

    expect(result.createdAt).toBe(result.updatedAt);
  });
});

describe("withUpdateTimestamp", () => {
  it("updatedAt だけを付与し、objectId と createdAt を含めない", () => {
    const result = withUpdateTimestamp(clientValues, () => new Date(NOW));

    expect(result).toEqual({ title: "hello", updatedAt: NOW });
    expect(result).not.toHaveProperty("objectId");
    expect(result).not.toHaveProperty("createdAt");
  });

  it("入力を変更しない", () => {
    const input = Object.freeze({ ...clientValues });

    withUpdateTimestamp(input);

    expect(input).toEqual(clientValues);
  });
});
