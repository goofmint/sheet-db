import * as clack from "@clack/prompts";
import { CancelledError } from "../errors.ts";
import type { Prompter } from "./prompter.ts";

async function unwrap<T>(answer: Promise<T | symbol>): Promise<T> {
  const value = await answer;
  if (clack.isCancel(value)) {
    throw new CancelledError();
  }
  return value as T;
}

type Validate = ((value: string) => string | undefined) | undefined;

/** 未入力のとき clack は `undefined` を渡すため、空文字にそろえる。 */
function validateOption(validate: Validate) {
  return validate
    ? { validate: (value: string | undefined) => validate(value ?? "") }
    : {};
}

/** `@clack/prompts` による対話モードの入出力。 */
export function createClackPrompter(): Prompter {
  return {
    intro: (message) => clack.intro(message),
    outro: (message) => clack.outro(message),
    info: (message) => clack.log.info(message),
    async text({ validate, ...prompt }) {
      const value = await unwrap<string | undefined>(
        clack.text({ ...prompt, ...validateOption(validate) }),
      );
      return value ?? "";
    },
    async password({ validate, ...prompt }) {
      const value = await unwrap<string | undefined>(
        clack.password({ ...prompt, ...validateOption(validate) }),
      );
      return value ?? "";
    },
    confirm: (prompt) => unwrap<boolean>(clack.confirm(prompt)),
    async select<T extends string>({
      message,
      options,
      initialValue,
    }: Parameters<Prompter["select"]>[0]) {
      const value = await unwrap<string>(
        clack.select<string>({
          message,
          options: options.map((option) => ({ ...option })),
          ...(initialValue === undefined ? {} : { initialValue }),
        }),
      );
      return value as T;
    },
  };
}
