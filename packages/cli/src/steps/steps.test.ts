import { describe, expect, it } from "vitest";
import { createFakePrompter } from "../../test/fake-prompter.ts";
import { setupContext } from "../../test/setup-context.ts";
import { runSteps, SETUP_STEPS } from "./index.ts";
import { suggestWorkerName } from "./project.ts";

describe("SETUP_STEPS", () => {
  it("設計 §8.1 の順に並び、ID が重複しない", () => {
    const ids = SETUP_STEPS.map((step) => step.id);
    expect(ids).toEqual([
      "cloudflare-account",
      "project",
      "storage",
      "google-oauth",
      "settings",
      "deploy",
      "setup-browser",
      "github-actions",
    ]);
  });
});

describe("runSteps", () => {
  it("前のステップの完了を待って順に実行し、失敗したら止まる", async () => {
    const log: string[] = [];
    const step = (id: string, fail = false) => ({
      id,
      async run() {
        log.push(`${id}:start`);
        await new Promise((resolve) => setTimeout(resolve, 1));
        if (fail) {
          throw new Error(id);
        }
        log.push(`${id}:end`);
      },
    });
    await expect(
      runSteps([step("a"), step("b", true), step("c")], await setupContext()),
    ).rejects.toThrow("b");
    expect(log).toEqual(["a:start", "a:end", "b:start"]);
  });
});

/** 質問だけを行うステップ。 */
const QUESTION_STEPS = SETUP_STEPS.filter(
  (step) => !["deploy", "setup-browser", "github-actions"].includes(step.id),
);

describe("各ステップの質問", () => {
  it("回答を検証して設定に反映し、不正な入力は聞き直す", async () => {
    const fake = createFakePrompter([
      "",
      "My App",
      "Bad Name",
      "my-worker",
      "",
      "google_drive",
      "",
      "client-id",
      "with space",
      "client-secret",
      "key",
      "1",
      "",
      "-1",
      "60",
      false,
      false,
      "",
      "",
      "",
    ]);
    const ctx = await setupContext({ prompter: fake.prompter });
    await runSteps(QUESTION_STEPS, ctx);

    expect(ctx.config).toEqual({
      version: 1,
      projectName: "My App",
      workerName: "my-worker",
      settings: {
        storage_provider: "google_drive",
        cache_ttl_seconds: 60,
        allow_create_sheet_via_api: false,
        google_api_key: "key",
        google_project_number: "1",
        allow_add_column_via_api: false,
        verify_user_emails: false,
      },
      secrets: [],
    });
    expect(fake.rejected).toHaveLength(5);
    expect(fake.queue).toEqual([]);
    expect(fake.questions[1]?.initialValue).toBe("my-app");
  });

  it("フラグや環境変数で渡された項目は質問しない", async () => {
    const fake = createFakePrompter([
      "worker",
      "",
      "google_drive",
      "id",
      "secret",
      "key",
      "1",
      "",
      true,
      true,
      "",
      "",
      "",
    ]);
    await runSteps(
      QUESTION_STEPS,
      await setupContext({
        prompter: fake.prompter,
        answers: { projectName: "App", cacheTtlSeconds: "100" },
      }),
    );
    expect(fake.questions).toHaveLength(13);
  });

  it("既存の値を初期値にし、カスタムドメインは空にすると消える", async () => {
    const fake = createFakePrompter([
      "App",
      "app",
      "",
      "google_drive",
      "id",
      "secret",
      "key",
      "1",
      "",
      "75",
      true,
      true,
      "",
      "",
      "",
    ]);
    const ctx = await setupContext({
      prompter: fake.prompter,
      config: {
        version: 1,
        projectName: "Old",
        workerName: "old",
        customDomain: "old.example.com",
        settings: {
          storage_provider: "google_drive",
          cache_ttl_seconds: 75,
          allow_create_sheet_via_api: false,
        },
        secrets: [],
      },
    });
    await runSteps(QUESTION_STEPS, ctx);
    expect(fake.questions.map((question) => question.initialValue)).toEqual([
      "Old",
      "old",
      "old.example.com",
      "google_drive",
      undefined,
      undefined,
      undefined,
      undefined,
      "",
      "75",
      false,
      true,
      "",
      "",
      "",
    ]);
    expect(ctx.config).not.toHaveProperty("customDomain");
  });
});

describe("suggestWorkerName", () => {
  it.each([
    ["My App!", "my-app"],
    ["--a__b--", "a-b"],
    ["日本語", "sheetdb"],
    [`${"a".repeat(62)} b`, "a".repeat(62)],
  ])("%s → %s", (name, expected) => {
    expect(suggestWorkerName(name)).toBe(expected);
  });
});
