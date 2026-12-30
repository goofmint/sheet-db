import { describe, expect, it } from "vitest";
import { createFakePrompter } from "../../test/fake-prompter.ts";
import { DATABASE_ID } from "../../test/fake-wrangler.ts";
import { setupContext } from "../../test/setup-context.ts";
import { projectStep } from "./project.ts";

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
