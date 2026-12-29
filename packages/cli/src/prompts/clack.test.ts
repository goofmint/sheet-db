import * as clack from "@clack/prompts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CancelledError } from "../errors.ts";
import { createClackPrompter } from "./clack.ts";

const cancelled = Symbol("cancel");

vi.mock("@clack/prompts", () => ({
  intro: vi.fn(),
  outro: vi.fn(),
  log: { info: vi.fn() },
  text: vi.fn(),
  password: vi.fn(),
  confirm: vi.fn(),
  select: vi.fn(),
  isCancel: (value: unknown) => value === cancelled,
}));

const prompter = createClackPrompter();
const message = "質問";
const options = [{ value: "a", label: "A" }];

beforeEach(() => {
  vi.resetAllMocks();
});

describe("createClackPrompter", () => {
  it("回答をそのまま返す", async () => {
    vi.mocked(clack.text).mockResolvedValue("text");
    vi.mocked(clack.password).mockResolvedValue("hidden");
    vi.mocked(clack.confirm).mockResolvedValue(true);
    vi.mocked(clack.select).mockResolvedValue("a");

    expect(await prompter.text({ message, initialValue: "x" })).toBe("text");
    expect(await prompter.password({ message })).toBe("hidden");
    expect(await prompter.confirm({ message })).toBe(true);
    expect(await prompter.select({ message, options })).toBe("a");
    await prompter.select({ message, options, initialValue: "a" });
    expect(clack.text).toHaveBeenCalledWith({ message, initialValue: "x" });
    expect(clack.select).toHaveBeenLastCalledWith({
      message,
      options,
      initialValue: "a",
    });
  });

  it("未入力は空文字として検証し、空文字を返す", async () => {
    // 型定義では string だが、未入力のまま確定すると undefined になる
    vi.mocked(clack.text).mockResolvedValue(undefined as unknown as string);
    vi.mocked(clack.password).mockResolvedValue(undefined as unknown as string);
    const validate = vi.fn(() => "必須です");

    expect(await prompter.text({ message, validate })).toBe("");
    expect(await prompter.password({ message, validate })).toBe("");
    const passed = vi.mocked(clack.text).mock.calls[0]?.[0].validate;
    expect(typeof passed === "function" && passed(undefined)).toBe("必須です");
    expect(validate).toHaveBeenCalledWith("");
  });

  it("中断されたら CancelledError を投げる", async () => {
    for (const mock of [clack.text, clack.password, clack.confirm]) {
      vi.mocked(mock as typeof clack.text).mockResolvedValue(
        cancelled as never,
      );
    }
    vi.mocked(clack.select).mockResolvedValue(cancelled);
    for (const answer of [
      prompter.text({ message }),
      prompter.password({ message }),
      prompter.confirm({ message }),
      prompter.select({ message, options }),
    ]) {
      await expect(answer).rejects.toBeInstanceOf(CancelledError);
    }
  });

  it("メッセージを clack に渡す", () => {
    prompter.intro("a");
    prompter.info("b");
    prompter.outro("c");
    expect(clack.intro).toHaveBeenCalledWith("a");
    expect(clack.log.info).toHaveBeenCalledWith("b");
    expect(clack.outro).toHaveBeenCalledWith("c");
  });
});
