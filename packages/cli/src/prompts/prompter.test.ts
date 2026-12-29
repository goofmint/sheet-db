import { expect, it, vi } from "vitest";
import { createSilentPrompter } from "./prompter.ts";

it("メッセージは出力し、質問はすべてエラーにする", async () => {
  const write = vi.fn();
  const prompter = createSilentPrompter(write);
  prompter.intro("a");
  prompter.info("b");
  prompter.outro("c");
  expect(write.mock.calls).toEqual([["a"], ["b"], ["c"]]);

  const message = "質問";
  for (const answer of [
    prompter.text({ message }),
    prompter.password({ message }),
    prompter.confirm({ message }),
    prompter.select({ message, options: [] }),
  ]) {
    await expect(answer).rejects.toThrow("非対話モードでは入力できません");
  }
});
