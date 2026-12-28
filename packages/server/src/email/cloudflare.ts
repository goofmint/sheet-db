import { EmailMessage as RawEmailMessage } from "cloudflare:email";
import { z } from "zod";
import type { Clock } from "../parse/index.ts";
import { EmailSendError } from "./errors.ts";
import { buildMimeMessage, type EmailSender } from "./mime.ts";
import type { EmailMessage, EmailProvider } from "./provider.ts";

const errorCodeSchema = z.object({ code: z.string().regex(/^E_[A-Z_]+$/) });

/** Cloudflare Email Service の送信バインディングでメールを送る（設計 §6.3）。 */
export class CloudflareEmailProvider implements EmailProvider {
  readonly delivers = true;
  readonly #binding: SendEmail;
  readonly #from: EmailSender;
  readonly #now: Clock;

  constructor(
    binding: SendEmail,
    from: EmailSender,
    now: Clock = () => new Date(),
  ) {
    this.#binding = binding;
    this.#from = from;
    this.#now = now;
  }

  async send(message: EmailMessage): Promise<void> {
    try {
      const raw = buildMimeMessage({
        from: this.#from,
        message,
        date: this.#now(),
      });
      await this.#binding.send(
        new RawEmailMessage(this.#from.address, message.to, raw),
      );
    } catch (error) {
      throw new EmailSendError(errorCodeSchema.safeParse(error).data?.code);
    }
  }
}
