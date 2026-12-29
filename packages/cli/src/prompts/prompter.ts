import { CliError } from "../errors.ts";

export interface TextPrompt {
  message: string;
  initialValue?: string;
  /** 不正なら利用者に見せる理由を返す。 */
  validate?: (value: string) => string | undefined;
}

export interface PasswordPrompt {
  message: string;
  validate?: (value: string) => string | undefined;
}

export interface ConfirmPrompt {
  message: string;
  initialValue?: boolean;
}

export interface SelectPrompt<T extends string> {
  message: string;
  options: readonly { value: T; label: string }[];
  initialValue?: T;
}

/**
 * ウィザードの入出力。テストでは差し替える。
 * 利用者が中断したら、質問のメソッドは `CancelledError` を投げる。
 */
export interface Prompter {
  intro(message: string): void;
  outro(message: string): void;
  info(message: string): void;
  text(prompt: TextPrompt): Promise<string>;
  /** 秘匿情報の入力。入力内容は画面に表示しない。 */
  password(prompt: PasswordPrompt): Promise<string>;
  confirm(prompt: ConfirmPrompt): Promise<boolean>;
  select<T extends string>(prompt: SelectPrompt<T>): Promise<T>;
}

/** 非対話モード用。メッセージは 1 行ずつ出力し、質問はすべてエラーにする。 */
export function createSilentPrompter(write: (line: string) => void): Prompter {
  const refuse = (prompt: { message: string }): Promise<never> =>
    Promise.reject(
      new CliError(`非対話モードでは入力できません: ${prompt.message}`),
    );
  return {
    intro: write,
    outro: write,
    info: write,
    text: refuse,
    password: refuse,
    confirm: refuse,
    select: refuse,
  };
}
