import type { SetupContext } from "../src/steps/index.ts";
import { createFakePrompter } from "./fake-prompter.ts";
import { createFakeWrangler } from "./fake-wrangler.ts";

/** ステップに渡す状態を作る。指定しない項目は、何も起きないものになる。 */
export async function setupContext(
  overrides: Partial<SetupContext> = {},
): Promise<SetupContext> {
  return {
    interactive: true,
    prompter: createFakePrompter([]).prompter,
    answers: {},
    config: { version: 1, settings: {}, secrets: [] },
    secretValues: {},
    wrangler: overrides.wrangler ?? (await createFakeWrangler()).wrangler,
    saveConfig: () => Promise.resolve(),
    ...overrides,
  };
}
