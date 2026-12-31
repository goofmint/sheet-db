import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EmailSendError as EmailSendErrorType } from "./index.ts";
import { logsOf } from "../../test/logs.ts";

// 組み立てた本文を検証できるよう、引数を保持するだけの型に置き換える
vi.mock("cloudflare:email", () => ({
  EmailMessage: class {
    constructor(
      readonly from: string,
      readonly to: string,
      readonly raw: string,
    ) {}
  },
}));

// Worker 本体（src/index.ts）の起動時に本物の cloudflare:email で読み込まれているため、
// 置き換えた型が使われるように読み直す
vi.resetModules();
const {
  CloudflareEmailProvider,
  createEmailProviderFromEnv,
  EmailDisabledError,
  EmailSendError,
  NoopEmailProvider,
} = await import("./index.ts");

const message = {
  to: "user@example.net",
  subject: "件名",
  text: "text",
  html: "<p>html</p>",
};

function fakeBinding() {
  const send = vi.fn<(message: unknown) => Promise<EmailSendResult>>();
  send.mockResolvedValue({ messageId: "id" });
  return { send, binding: { send } as unknown as SendEmail };
}

const catchError = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (e: unknown) => e,
  );

describe("CloudflareEmailProvider", () => {
  it("組み立てたメッセージをバインディングへ渡す", async () => {
    const { send, binding } = fakeBinding();
    const provider = new CloudflareEmailProvider(
      binding,
      { address: "noreply@example.com", name: "App" },
      () => new Date("2026-12-28T00:00:00Z"),
    );

    await provider.send(message);

    expect(provider.delivers).toBe(true);
    expect(send).toHaveBeenCalledOnce();
    const sent = send.mock.calls[0]?.[0] as Record<string, string>;
    expect(sent).toMatchObject({
      from: "noreply@example.com",
      to: "user@example.net",
    });
    expect(sent["raw"]).toContain('From: "App"\r\n <noreply@example.com>\r\n');
    expect(sent["raw"]).toContain("Date: Mon, 28 Dec 2026 00:00:00 +0000\r\n");
    expect(sent["raw"]).toContain(btoa(message.text));
    expect(sent["raw"]).toContain(btoa(message.html));
  });

  it.each([
    [{ code: "E_RATE_LIMIT_EXCEEDED" }, "E_RATE_LIMIT_EXCEEDED"],
    [{ code: "user@example.net" }, undefined],
    [{}, undefined],
  ])("送信失敗 %j は宛先を含まない例外にする", async (extra, code) => {
    const { send, binding } = fakeBinding();
    send.mockRejectedValue(
      Object.assign(new Error("rejected: user@example.net"), extra),
    );
    const provider = new CloudflareEmailProvider(binding, {
      address: "noreply@example.com",
    });

    const error = await catchError(provider.send(message));

    expect(error).toBeInstanceOf(EmailSendError);
    expect((error as EmailSendErrorType).code).toBe(code);
    expect((error as Error).message).not.toContain("user@example.net");
    expect((error as Error).cause).toBeUndefined();
  });

  it("不正な宛先はバインディングを呼ばずに失敗する", async () => {
    const { send, binding } = fakeBinding();
    const provider = new CloudflareEmailProvider(binding, {
      address: "noreply@example.com",
    });

    const to = "a@example.net\r\nBcc: b@example.net";
    const error = await catchError(provider.send({ ...message, to }));

    expect(error).toBeInstanceOf(EmailSendError);
    expect((error as Error).message).not.toContain("example.net");
    expect(send).not.toHaveBeenCalled();
  });
});

describe("NoopEmailProvider", () => {
  it("配送せずにメールを記録する", async () => {
    const provider = new NoopEmailProvider();

    await provider.send(message);

    expect(provider.delivers).toBe(false);
    expect(provider.messages).toEqual([message]);
  });
});

describe("createEmailProviderFromEnv", () => {
  const warn = vi.spyOn(console, "warn");
  beforeEach(() => {
    warn.mockReset();
  });
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("EMAIL があれば email_from と app_name を送信元にする", async () => {
    const { send, binding } = fakeBinding();
    const provider = createEmailProviderFromEnv(
      { EMAIL: binding },
      { email_from: "noreply@example.com", app_name: "My App" },
    );

    expect(provider).toBeInstanceOf(CloudflareEmailProvider);
    await provider.send(message);
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      from: "noreply@example.com",
      raw: expect.stringContaining('From: "My App"') as string,
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([undefined, "", "secret-value"])(
    "email_from が %j なら EmailDisabledError",
    (email_from) => {
      const create = () =>
        createEmailProviderFromEnv(
          { EMAIL: fakeBinding().binding },
          email_from === undefined ? {} : { email_from },
        );

      expect(create).toThrow(EmailDisabledError);
      expect(create).not.toThrow(/secret-value/);
    },
  );

  it("EMAIL が無ければ警告を出して配送しない実装を返す", () => {
    const provider = createEmailProviderFromEnv({}, {});

    expect(provider).toBeInstanceOf(NoopEmailProvider);
    expect(provider.delivers).toBe(false);
    expect(logsOf(warn)).toEqual([
      { level: "warn", event: "email_delivery_disabled" },
    ]);
  });
});
