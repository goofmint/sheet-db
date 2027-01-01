import { describe, expect, it } from "vitest";
import { browserCommand, createHost, launch } from "./host.ts";

describe("browserCommand", () => {
  it.each([
    ["darwin", ["open", ["https://a"]]],
    ["win32", ["cmd", ["/c", "start", "", "https://a"]]],
    ["linux", ["xdg-open", ["https://a"]]],
  ] as const)("%s", (platform, expected) => {
    expect(browserCommand(platform, "https://a")).toEqual(expected);
  });
});

describe("launch", () => {
  const node = (source: string, waitMs?: number) =>
    launch(process.execPath, ["-e", source], waitMs);

  it("終了コードで成否を判断する", async () => {
    expect(await node("process.exit(0)", 10_000)).toBe(true);
    expect(await node("process.exit(3)", 10_000)).toBe(false);
  });

  it("コマンドが無ければ false", async () => {
    expect(await launch("sheetdb-no-such-command", [])).toBe(false);
  });

  it("終了しなければ、一定時間で成功とみなす", async () => {
    expect(await node("setTimeout(() => {}, 1000)", 10)).toBe(true);
  });
});

describe("createHost", () => {
  it("実際の時計で待つ", async () => {
    const host = createHost();
    const start = host.now();
    await host.sleep(20);
    expect(host.now()).toBeGreaterThan(start);
  });

  it("通信エラーを例外にする", async () => {
    await expect(createHost().fetch("invalid:", {})).rejects.toThrow();
  });
});
