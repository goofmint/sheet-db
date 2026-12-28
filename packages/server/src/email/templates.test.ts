import { env as testEnv } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigError, setConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import { configs, emailTokens } from "../db/schema.ts";
import type { Bindings } from "../env.ts";
import { EmailDisabledError } from "./errors.ts";
import { NoopEmailProvider } from "./provider.ts";
import {
  buildTokenEmail,
  sendPasswordResetEmail,
  sendVerificationEmail,
} from "./templates.ts";
import { createEmailToken, getEmailToken } from "./tokens.ts";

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

describe("buildTokenEmail", () => {
  it("HTML ではアプリ名とリンクをエスケープする", async () => {
    const { text, html } = await buildTokenEmail("reset", {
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

describe.each([
  ["reset", sendPasswordResetEmail, "request_password_reset"],
  ["verify", sendVerificationEmail, "verify_email"],
] as const)("%s のメール", (kind, sendEmail, path) => {
  it("新しいトークンのリンクを送り、同じ種別の古いトークンを失効させる", async () => {
    const send = vi.spyOn(NoopEmailProvider.prototype, "send");
    await setConfig(db, env, "public_url", "https://api.example.com/parse/");
    await setConfig(db, env, "app_name", "My App");
    const { userObjectId } = user;
    const other = kind === "reset" ? "verify" : "reset";
    const old = await createEmailToken(db, { ...user, kind });
    const unrelated = await createEmailToken(db, { ...user, kind: other });

    await sendEmail(db, env, user);

    expect(send).toHaveBeenCalledOnce();
    const message = send.mock.calls[0]![0];
    expect(message.to).toBe(user.email);
    expect(message.subject).toContain("My App");
    const link = /^https:.*$/m.exec(message.text)![0];
    const [base, token = ""] = link.split("?token=");
    expect(base).toBe(`https://api.example.com/parse/apps/my%20app/${path}`);
    expect(await getEmailToken(db, token, kind)).toEqual({ userObjectId });
    expect(await getEmailToken(db, old, kind)).toBeUndefined();
    expect(await getEmailToken(db, unrelated, other)).toBeDefined();
  });

  it("同時に送っても、有効なトークンは 1 件だけ残る", async () => {
    await setConfig(db, env, "public_url", "https://api.example.com/parse");

    await Promise.all([1, 2, 3].map(() => sendEmail(db, env, user)));

    expect(await db.select().from(emailTokens)).toHaveLength(1);
  });

  it("app_name が無ければ SheetDB を使う", async () => {
    const send = vi.spyOn(NoopEmailProvider.prototype, "send");
    await setConfig(db, env, "public_url", "https://api.example.com/parse");

    await sendEmail(db, env, user);

    expect(send.mock.calls[0]![0].subject).toContain("SheetDB");
  });

  it("設定が足りなければ、トークンを変更せずに失敗する", async () => {
    const old = await createEmailToken(db, { ...user, kind });

    await expect(sendEmail(db, env, user)).rejects.toThrow(ConfigError);
    await setConfig(db, env, "public_url", "https://api.example.com/parse");
    const EMAIL = { send: vi.fn() } as unknown as SendEmail;
    await expect(sendEmail(db, { ...env, EMAIL }, user)).rejects.toThrow(
      EmailDisabledError,
    );

    const tokens = await db.select().from(emailTokens);
    expect(tokens.map(({ token }) => token)).toEqual([old]);
  });
});
