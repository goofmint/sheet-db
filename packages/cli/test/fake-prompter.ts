import type { Prompter } from "../src/prompts/prompter.ts";

/** 回答を順番に返すプロンプト。検証に失敗した回答は記録し、次の回答で再入力する。 */
export function createFakePrompter(answers: (string | boolean)[]) {
  const queue = [...answers];
  const questions: { message: string; initialValue?: unknown }[] = [];
  const messages: string[] = [];
  const rejected: string[] = [];

  function take<T>(prompt: { message: string }): T {
    if (queue.length === 0) {
      throw new Error(`回答が用意されていません: ${prompt.message}`);
    }
    return queue.shift() as T;
  }

  function next<T>(prompt: { message: string; initialValue?: unknown }): T {
    questions.push(prompt);
    return take(prompt);
  }

  const input: Prompter["text"] = (prompt) => {
    let value = next<string>(prompt);
    for (;;) {
      const reason = prompt.validate?.(value);
      if (reason === undefined) {
        return Promise.resolve(value);
      }
      rejected.push(reason);
      value = take(prompt);
    }
  };

  const prompter: Prompter = {
    intro: (message) => void messages.push(message),
    outro: (message) => void messages.push(message),
    info: (message) => void messages.push(message),
    text: input,
    password: input,
    confirm: (prompt) => Promise.resolve(next<boolean>(prompt)),
    select: (prompt) => Promise.resolve(next(prompt)),
  };
  return { prompter, questions, messages, rejected, queue };
}
