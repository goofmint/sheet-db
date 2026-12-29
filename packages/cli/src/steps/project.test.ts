import { expect, it } from "vitest";
import { createFakePrompter } from "../../test/fake-prompter.ts";
import { projectStep } from "./project.ts";

it.each([
  ["同じ Worker なら登録済みの Secret を引き継ぐ", "old", ["MASTER_KEY"]],
  ["Worker を変えたら未登録に戻す", "new", []],
])("%s", async (_, workerName, secrets) => {
  const config = {
    version: 1 as const,
    projectName: "App",
    workerName: "old",
    settings: {},
    secrets: ["MASTER_KEY" as const],
  };
  await projectStep.run({
    interactive: false,
    prompter: createFakePrompter([]).prompter,
    answers: { workerName },
    config,
    saveConfig: () => Promise.resolve(),
  });
  expect(config.secrets).toEqual(secrets);
});
