import { describe, expect, it } from "vitest";
import { createFakeHost, json } from "../../test/fake-host.ts";
import { createFakePrompter } from "../../test/fake-prompter.ts";
import { setupContext } from "../../test/setup-context.ts";
import type { Answers } from "../options.ts";
import { setupBrowserStep } from "./setup-browser.ts";

const endpoint = "https://app.example.workers.dev";
const URL_WITH_TOKEN = `${endpoint}/setup?token=to-ken_1`;

interface SetupOptions {
  answers?: Answers;
  inputs?: (string | boolean)[];
  interactive?: boolean;
  fake?: ReturnType<typeof createFakeHost>;
}

async function setup({
  answers = { APPLICATION_ID: "app-id", MASTER_KEY: "dummy-value" },
  inputs = [],
  interactive = true,
  fake = createFakeHost(),
}: SetupOptions = {}) {
  const prompter = createFakePrompter(inputs);
  const ctx = await setupContext({
    interactive,
    prompter: prompter.prompter,
    answers,
    host: fake.host,
    config: { version: 1, settings: {}, secrets: [], endpoint },
  });
  return { ...prompter, ...fake, ctx };
}

describe("setupBrowserStep", () => {
  it("ブラウザを開いて完了を待ち、接続情報を表示する", async () => {
    const { ctx, opened, messages, questions } = await setup();
    await setupBrowserStep.run(ctx);
    expect(opened).toEqual([URL_WITH_TOKEN]);
    expect(questions).toEqual([]);
    expect(messages.join("\n")).not.toContain(URL_WITH_TOKEN);
    expect(messages.at(-1)).toBe(
      `セットアップが完了しました。\nエンドポイント: ${endpoint}/parse\nApplication ID: app-id\nマスターキー: dummy-value`,
    );
  });

  it("ブラウザを開けなければ URL を表示して待つ", async () => {
    const { ctx, messages } = await setup({ fake: createFakeHost([], false) });
    await setupBrowserStep.run(ctx);
    expect(messages.join("\n")).toContain(URL_WITH_TOKEN);
    expect(messages.at(-1)).toContain("完了しました");
  });

  it("生成していない値は入力してもらう", async () => {
    const { ctx, requests, rejected } = await setup({
      answers: {},
      inputs: [true, "", "typed-id", " typed-key "],
    });
    await setupBrowserStep.run(ctx);
    expect(rejected).toHaveLength(1);
    expect(requests[0]?.init.headers).toEqual({
      "X-Parse-Application-Id": "typed-id",
      "X-Parse-Master-Key": "typed-key",
    });
    expect(ctx.answers).toEqual({});
  });

  it("再実行時に断れば、何も呼び出さずに終わる", async () => {
    const { ctx, requests, messages } = await setup({
      answers: {},
      inputs: [false],
    });
    await setupBrowserStep.run(ctx);
    expect(requests).toEqual([]);
    expect(messages.at(-1)).toContain("Google 連携は行っていません");
  });

  it("非対話モードではブラウザを開かず、トークンも発行しない", async () => {
    const { ctx, requests, opened, messages } = await setup({
      interactive: false,
    });
    await setupBrowserStep.run(ctx);
    expect([requests, opened]).toEqual([[], []]);
    expect(messages.join()).toContain(`${endpoint}/parse`);
    expect(messages.join()).not.toContain("dummy-value");
  });

  it("失敗したら完了を表示しない", async () => {
    const { ctx, messages, opened } = await setup({
      fake: createFakeHost([json({ code: 119, error: "x" }, 403)]),
    });
    await expect(setupBrowserStep.run(ctx)).rejects.toThrow("違う");
    expect(opened).toEqual([]);
    expect(messages.join()).not.toContain("完了しました");
  });

  it("デプロイ先が無ければエラーにする", async () => {
    const { ctx } = await setup();
    delete ctx.config.endpoint;
    await expect(setupBrowserStep.run(ctx)).rejects.toThrow("URL");
  });
});
