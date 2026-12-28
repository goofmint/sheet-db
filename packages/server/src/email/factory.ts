import type { ResolvedConfig } from "@sheetdb/shared";
import type { Bindings } from "../env.ts";
import { CloudflareEmailProvider } from "./cloudflare.ts";
import { EmailDisabledError } from "./errors.ts";
import { emailAddressSchema } from "./mime.ts";
import { NoopEmailProvider, type EmailProvider } from "./provider.ts";

/**
 * 環境に応じたメール送信の実装を返す。
 *
 * - `EMAIL` バインディングがあれば Cloudflare Email Service。`email_from` が
 *   未設定または不正なら `EmailDisabledError`
 * - 無ければ配送しない `NoopEmailProvider`（`delivers` が false）。警告をログに出す
 */
export function createEmailProviderFromEnv(
  env: Pick<Bindings, "EMAIL">,
  config: Pick<ResolvedConfig, "email_from" | "app_name">,
): EmailProvider {
  if (!env.EMAIL) {
    console.warn(
      "EMAIL バインディングが無いため、メールは配送されません（NoopEmailProvider）",
    );
    return new NoopEmailProvider();
  }
  const address = emailAddressSchema.safeParse(config.email_from);
  if (!address.success) {
    throw new EmailDisabledError("設定 email_from が未設定または不正です");
  }
  return new CloudflareEmailProvider(env.EMAIL, {
    address: address.data,
    name: config.app_name,
  });
}
