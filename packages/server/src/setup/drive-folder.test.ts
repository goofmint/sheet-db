import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DriveUnavailableError, isWritableFolder } from "./drive-folder.ts";

const unauthorized = () => new Response(null, { status: 401 });
const folder = () =>
  Response.json({
    mimeType: "application/vnd.google-apps.folder",
    trashed: false,
    capabilities: { canAddChildren: true },
  });

describe("isWritableFolder", () => {
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  let generation: number;
  const tokenProvider = {
    getAccessToken: () => Promise.resolve(`dummy-${generation}`),
    invalidate: vi.fn(() => {
      generation += 1;
    }),
  };
  const sentTokens = () =>
    fetchSpy.mock.calls.map(([, init]) =>
      new Headers(init?.headers).get("authorization"),
    );

  beforeEach(() => {
    generation = 1;
  });
  afterEach(() => {
    fetchSpy.mockReset();
    tokenProvider.invalidate.mockClear();
  });

  it("トークンを取り直して再試行する", async () => {
    fetchSpy
      .mockImplementationOnce(() => Promise.resolve(unauthorized()))
      .mockImplementationOnce(() => Promise.resolve(folder()));

    await expect(isWritableFolder(tokenProvider, "folder-1")).resolves.toBe(
      true,
    );
    expect(sentTokens()).toEqual(["Bearer dummy-1", "Bearer dummy-2"]);
  });

  it("401 が続けば、1 回だけ再試行して終える", async () => {
    fetchSpy.mockImplementation(() => Promise.resolve(unauthorized()));

    await expect(isWritableFolder(tokenProvider, "folder-1")).rejects.toThrow(
      DriveUnavailableError,
    );
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(tokenProvider.invalidate).toHaveBeenCalledTimes(1);
  });

  it("成功応答の本文を読み取れなければ、使えないフォルダとは扱わない", async () => {
    fetchSpy.mockImplementation(() =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error("切断"));
            },
          }),
        ),
      ),
    );

    await expect(isWritableFolder(tokenProvider, "folder-1")).rejects.toThrow(
      DriveUnavailableError,
    );
  });
});
