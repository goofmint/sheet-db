import { describe, expect, it } from "vitest";
import { createFakePrompter } from "../../test/fake-prompter.ts";
import { DATABASE_ID } from "../../test/fake-wrangler.ts";
import { setupContext } from "../../test/setup-context.ts";
import { runSteps, SETUP_STEPS } from "./index.ts";
import { projectStep, suggestWorkerName } from "./project.ts";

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
const QUESTION_STEPS = SETUP_STEPS.filter((step) => step.id !== "deploy");

describe("各ステップの質問", () => {
  it("回答を検証して設定に反映し、不正な入力は聞き直す", async () => {
    const fake = createFakePrompter([
      "",
      "My App",
      "Bad Name",
      "my-worker",
      "",
      "google_drive",
      "-1",
      "60",
      false,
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
      },
      secrets: [],
    });
    expect(fake.rejected).toHaveLength(3);
    expect(fake.queue).toEqual([]);
    expect(fake.questions[1]?.initialValue).toBe("my-app");
  });

  it("フラグや環境変数で渡された項目は質問しない", async () => {
    const fake = createFakePrompter(["worker", "", "s3", true]);
    await runSteps(
      QUESTION_STEPS,
      await setupContext({
        prompter: fake.prompter,
        answers: { projectName: "App", cacheTtlSeconds: "100" },
      }),
    );
    expect(fake.questions).toHaveLength(4);
  });

  it("既存の値を初期値にし、カスタムドメインは空にすると消える", async () => {
    const fake = createFakePrompter(["App", "app", "", "s3", "75", true]);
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
      "75",
      false,
    ]);
    expect(ctx.config).not.toHaveProperty("customDomain");
  });
});

describe("Worker 名の変更", () => {
  const existing = () => ({
    version: 1 as const,
    projectName: "App",
    workerName: "old",
    d1DatabaseId: DATABASE_ID,
    endpoint: "https://old.example.workers.dev",
    settings: {},
    secrets: ["MASTER_KEY" as const],
  });

  it("前の Worker の D1 と Secret の登録状況を引き継がない", async () => {
    const fake = createFakePrompter([]);
    const ctx = await setupContext({
      interactive: false,
      prompter: fake.prompter,
      answers: { workerName: "new" },
      config: existing(),
    });
    await projectStep.run(ctx);
    expect(ctx.config).toEqual({
      version: 1,
      projectName: "App",
      workerName: "new",
      settings: {},
      secrets: [],
    });
    expect(fake.messages.join()).toContain(DATABASE_ID);
  });

  it("同じ名前なら引き継ぐ", async () => {
    const ctx = await setupContext({ interactive: false, config: existing() });
    await projectStep.run(ctx);
    expect(ctx.config).toEqual(existing());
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
