import type { SetupContext } from "../src/steps/index.ts";
import { createFakeHost } from "./fake-host.ts";
import { createFakePrompter } from "./fake-prompter.ts";
import { createFakeWrangler } from "./fake-wrangler.ts";

/** ステップに渡す状態を作る。指定しない項目は、何も起きないものになる。 */
export async function setupContext(
  overrides: Partial<SetupContext> = {},
): Promise<SetupContext> {
  return {
    interactive: true,
    cwd: "/",
    prompter: createFakePrompter([]).prompter,
    answers: {},
    config: { version: 1, settings: {}, secrets: [] },
    wrangler: overrides.wrangler ?? (await createFakeWrangler()).wrangler,
    host: createFakeHost().host,
    saveConfig: () => Promise.resolve(),
    ...overrides,
  };
}
