import { env as testEnv } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigError, setConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import { configs, emailTokens } from "../db/schema.ts";
import type { Bindings } from "../env.ts";
import { EmailDisabledError } from "./errors.ts";
import { NoopEmailProvider } from "./provider.ts";
import { getEmailToken } from "./tokens.ts";
import {
  buildVerificationEmail,
  sendVerificationEmail,
} from "./verification.ts";

const env: Bindings = {
  DB: testEnv.DB,
  SHEET_WRITER: testEnv.SHEET_WRITER,
  APPLICATION_ID: "my app",
};
const db = createDb(testEnv.DB);
const user = { userObjectId: "alice00001", email: "alice@example.com" };

beforeEach(async () => {
  await db.delete(configs);
  await db.delete(emailTokens);
  vi.spyOn(console, "warn").mockReturnValue();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("buildVerificationEmail", () => {
  it("HTML ではアプリ名とリンクをエスケープする", () => {
    const { text, html } = buildVerificationEmail({
      to: user.email,
      appName: `<b>"A" & 'B'</b>`,
      link: "https://example.com/?a=1&b=2",
    });

    expect(text).toContain(`<b>"A" & 'B'</b>`);
    expect(text).toContain("https://example.com/?a=1&b=2");
    expect(html).toContain(
      "&lt;b&gt;&quot;A&quot; &amp; &#39;B&#39;&lt;/b&gt;",
    );
    expect(html).toContain('href="https://example.com/?a=1&amp;b=2"');
    expect(html).not.toContain("<b>");
  });
});

describe("sendVerificationEmail", () => {
  it("有効なトークンを含むリンクを送る", async () => {
    const send = vi.spyOn(NoopEmailProvider.prototype, "send");
    await setConfig(db, env, "public_url", "https://api.example.com/parse/");
    await setConfig(db, env, "app_name", "My App");

    await sendVerificationEmail(db, env, user);

    expect(send).toHaveBeenCalledOnce();
    const message = send.mock.calls[0]![0];
    expect(message.to).toBe(user.email);
    expect(message.subject).toContain("My App");
    const [, token = ""] =
      /^https:\/\/api\.example\.com\/parse\/apps\/my%20app\/verify_email\?token=(\S+)$/m.exec(
        message.text,
      ) ?? [];
    expect(await getEmailToken(db, token, "verify")).toEqual({
      userObjectId: user.userObjectId,
    });
  });

  it("app_name が無ければ SheetDB を使う", async () => {
    const send = vi.spyOn(NoopEmailProvider.prototype, "send");
    await setConfig(db, env, "public_url", "https://api.example.com/parse");

    await sendVerificationEmail(db, env, user);

    expect(send.mock.calls[0]![0].subject).toContain("SheetDB");
  });

  it("設定が足りなければ、トークンを発行せずに失敗する", async () => {
    await expect(sendVerificationEmail(db, env, user)).rejects.toThrow(
      ConfigError,
    );
    await setConfig(db, env, "public_url", "https://api.example.com/parse");
    const EMAIL = { send: vi.fn() } as unknown as SendEmail;
    await expect(
      sendVerificationEmail(db, { ...env, EMAIL }, user),
    ).rejects.toThrow(EmailDisabledError);

    expect(await db.select().from(emailTokens)).toEqual([]);
  });
});
