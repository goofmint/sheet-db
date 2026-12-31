import { describe, expect, it } from "vitest";
import { createFakeHost, json, NETWORK_ERROR } from "../../test/fake-host.ts";
import {
  issueSetupUrl,
  POLL_INTERVAL_MS,
  READY_TIMEOUT_MS,
  SETUP_TIMEOUT_MS,
  waitForCompletion,
} from "./client.ts";

const server = {
  endpoint: "https://app.example.workers.dev",
  applicationId: "app-id",
  masterKey: "dummy-value",
};
const many = (create: () => Response) => Array.from({ length: 700 }, create);

describe("issueSetupUrl", () => {
  it("マスターキーを付けてトークンを発行し、URL を返す", async () => {
    const { host, requests } = createFakeHost();
    expect(await issueSetupUrl(host, server)).toBe(
      "https://app.example.workers.dev/setup?token=to-ken_1",
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      url: "https://app.example.workers.dev/parse/_sheetdb/setup/token",
      init: {
        method: "POST",
        redirect: "error",
        headers: {
          "X-Parse-Application-Id": "app-id",
          "X-Parse-Master-Key": "dummy-value",
        },
      },
    });
  });

  it("デプロイの反映待ちと思われる失敗は再試行する", async () => {
    const { host, elapsed } = createFakeHost([
      NETWORK_ERROR,
      new Response("<html>", { status: 404 }),
      json({ code: 1, error: "x" }, 500),
      json({ code: 155, error: "x" }, 429),
      json({ token: "a&b" }),
    ]);
    expect(await issueSetupUrl(host, server)).toContain("token=to-ken_1");
    expect(elapsed()).toBe(5 * POLL_INTERVAL_MS);
  });

  it.each([
    [403, "マスターキーが違う"],
    [404, "HTTP 404"],
  ])(
    "Worker が %i で拒否したら再試行せず、鍵を表示しない",
    async (status, message) => {
      const { host, requests } = createFakeHost([
        json({ code: 119, error: "dummy-value" }, status),
      ]);
      const error = String(
        await issueSetupUrl(host, server).catch((e: unknown) => e),
      );
      expect(error).toContain(message);
      expect(error).not.toContain("dummy-value");
      expect(requests).toHaveLength(1);
    },
  );

  it("応答が無ければ期限で諦める", async () => {
    const { host, elapsed } = createFakeHost(
      many(() => new Response("", { status: 522 })),
    );
    await expect(issueSetupUrl(host, server)).rejects.toThrow(
      "応答がありません",
    );
    expect(elapsed()).toBe(READY_TIMEOUT_MS);
  });
});

describe("waitForCompletion", () => {
  it("完了するまで 3 秒ごとに確認し、一時的な失敗は無視する", async () => {
    const { host, requests, elapsed } = createFakeHost([
      json({ state: "pending" }),
      NETWORK_ERROR,
    ]);
    await waitForCompletion(host, server);
    expect(elapsed()).toBe(6000);
    expect(requests[0]).toMatchObject({
      url: "https://app.example.workers.dev/parse/_sheetdb/setup/status",
      init: { method: "GET" },
    });
  });

  it("30 分で諦める", async () => {
    const { host, elapsed } = createFakeHost(
      many(() => json({ state: "pending" })),
    );
    await expect(waitForCompletion(host, server)).rejects.toThrow("30 分以内");
    expect(elapsed()).toBe(SETUP_TIMEOUT_MS);
  });
});
