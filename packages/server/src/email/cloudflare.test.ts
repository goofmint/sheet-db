import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { createEmailProviderFromEnv, EmailSendError } from "./index.ts";

const message = {
  to: "user@example.net",
  subject: "パスワードの再設定",
  text: "本文",
  html: "<p>本文</p>",
};

// Miniflare の send_email は MIME を解析し、From や Message-ID の不備を拒否する
it("組み立てたメッセージを Miniflare の送信バインディングが受け付ける", async () => {
  const provider = createEmailProviderFromEnv(env, {
    email_from: "noreply@example.com",
    app_name: "シートDB",
  });

  expect(provider.delivers).toBe(true);
  await expect(provider.send(message)).resolves.toBeUndefined();
  await expect(provider.send({ ...message, to: "" })).rejects.toThrow(
    EmailSendError,
  );
});
