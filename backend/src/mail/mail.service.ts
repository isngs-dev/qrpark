import { Injectable, Logger } from '@nestjs/common';

/**
 * PASS-2: the mail service seam. Written new.
 *
 * MAIL_DELIVERY decides how mail goes out. PASS-2a knows only "off" (the
 * default): nothing is sent and no payment link can be made. SendGrid
 * ("sendgrid-sandbox", "sendgrid") arrives with PASS-2b; until then any other
 * value stops the app from starting. Tests install a fake transport
 * (test-support/mail.ts).
 *
 * The logs carry only the email kind, our email_message id and a short error
 * category: never the address, the subject, the body, the link or a key.
 */

export type MailMessage = {
  /** Our email_message id: sent to the mail service as a custom argument, so its answers map back. */
  ref: string;
  to: string;
  fromAddress: string;
  fromName: string;
  subject: string;
  text: string;
  html: string;
};

export type MailResult = { ok: true; messageId: string | null } | { ok: false; category: string };

export interface MailTransport {
  send(message: MailMessage): Promise<MailResult>;
}

export const MAIL_DELIVERY_VALUES = ['off'] as const;
/** One attempt, then one retry after this long. */
export const MAIL_RETRY_MS = 2_000;
/** Each attempt waits at most this long for the mail service. */
export const MAIL_TIMEOUT_MS = 10_000;

/** Stops the app from starting on a MAIL_DELIVERY this release does not have. */
export function assertMailConfig(env: NodeJS.ProcessEnv): void {
  const value = (env.MAIL_DELIVERY ?? 'off').trim() || 'off';
  if (!(MAIL_DELIVERY_VALUES as readonly string[]).includes(value)) {
    throw new Error(`MAIL_DELIVERY must be "off" in this release (SendGrid arrives with PASS-2b); got "${value.replace(/[^a-z-]/gi, '')}"`);
  }
  const url = env.PASS_PAY_URL?.trim();
  if (url && !/^https:\/\/[^/?#\s]+\/pay$/.test(url)) {
    throw new Error('PASS_PAY_URL must be https://<api host>/pay');
  }
}

@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);
  /** Null while MAIL_DELIVERY is off: nothing can be sent. */
  transport: MailTransport | null = null;
  fromAddress: string | null;
  payUrl: string | null;
  retryMs = MAIL_RETRY_MS;
  timeoutMs = MAIL_TIMEOUT_MS;

  constructor() {
    assertMailConfig(process.env);
    this.fromAddress = process.env.MAIL_FROM_ADDRESS?.trim() || null;
    this.payUrl = process.env.PASS_PAY_URL?.trim() || null;
  }

  /** True when a payment link can be emailed: a transport, a sender address and the pay page address. */
  canSend(): boolean {
    return this.transport !== null && this.fromAddress !== null && this.payUrl !== null;
  }

  /** One attempt and one retry. Never throws; never logs the message. */
  async send(kind: string, message: MailMessage): Promise<MailResult & { attempts: number }> {
    if (!this.transport) return { ok: false, category: 'mail-off', attempts: 0 };
    let last: MailResult = { ok: false, category: 'error' };
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      if (attempt === 2) await new Promise((resolve) => setTimeout(resolve, this.retryMs));
      last = await this.attempt(message);
      if (last.ok) {
        this.logger.log(`Mail ${kind} ${message.ref}: accepted`);
        return { ...last, attempts: attempt };
      }
    }
    this.logger.error(`Mail ${kind} ${message.ref}: not sent (${last.ok ? '' : last.category})`);
    return { ...last, attempts: 2 };
  }

  private async attempt(message: MailMessage): Promise<MailResult> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<MailResult>((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, category: 'timeout' }), this.timeoutMs);
      });
      const answer = await Promise.race([this.transport!.send(message), timeout]);
      // Only a short fixed-form category is kept, never text from the transport.
      return answer.ok ? answer : { ok: false, category: /^[a-z-]{1,32}$/.test(answer.category) ? answer.category : 'error' };
    } catch {
      // An error's own message may quote the request: it is never logged or kept.
      return { ok: false, category: 'error' };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
