import { Injectable, Logger } from '@nestjs/common';
import { SendGridTransport } from './sendgrid';
import { sendGridPublicKey } from './sendgrid-events';

/**
 * PASS-2: the mail service seam. Written new.
 *
 * MAIL_DELIVERY decides how mail goes out:
 *   off               (default) nothing is sent; no payment link can be made,
 *                     and a receipt is recorded NOT_SENT
 *   sendgrid-sandbox  SendGrid checks each message and delivers none
 *   sendgrid          delivered
 * Anything else stops the app from starting (assertMailConfig). Tests install
 * a fake transport (test-support/mail.ts); the SendGrid transport refuses to
 * make a request in a test run (sendgrid.ts).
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

export const MAIL_DELIVERY_VALUES = ['off', 'sendgrid-sandbox', 'sendgrid'] as const;
export type MailDelivery = (typeof MAIL_DELIVERY_VALUES)[number];
const EMAIL = /^[^\s@<>",;]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
/** One attempt, then one retry after this long. */
export const MAIL_RETRY_MS = 2_000;
/** Each attempt waits at most this long for the mail service. */
export const MAIL_TIMEOUT_MS = 10_000;

export function mailDelivery(env: NodeJS.ProcessEnv): MailDelivery {
  return ((env.MAIL_DELIVERY ?? 'off').trim() || 'off') as MailDelivery;
}

/**
 * Checked once, when the server starts; any problem stops it. Only variable
 * NAMES appear in a message, never a value (a key is never echoed).
 *   MAIL_DELIVERY              off | sendgrid-sandbox | sendgrid
 *   when not off:              SENDGRID_API_KEY, MAIL_FROM_ADDRESS (an address),
 *                              API_HOST, and PASS_PAY_URL = https://<API_HOST>/pay
 *   PASS_PAY_URL, if set:      https://<host>/pay
 *   SENDGRID_EVENT_PUBLIC_KEY: if set, SendGrid's P-256 verification key
 *   MAIL_TEST_ALLOW:           if set, comma-separated addresses (PASS-2c test email)
 */
export function assertMailConfig(env: NodeJS.ProcessEnv): void {
  const value = mailDelivery(env);
  if (!(MAIL_DELIVERY_VALUES as readonly string[]).includes(value)) {
    throw new Error('MAIL_DELIVERY must be off, sendgrid-sandbox or sendgrid.');
  }
  const url = env.PASS_PAY_URL?.trim();
  if (url && !/^https:\/\/[^/?#\s@:]+\/pay$/.test(url)) {
    throw new Error('PASS_PAY_URL must be https://<api host>/pay');
  }
  // PASS-2c: pay at the desk draws PASS_PAY_URL#token as a QR even while email is off, so the
  // address must be our own API host in every mode (whenever API_HOST is set).
  if (url && env.API_HOST?.trim() && url !== `https://${env.API_HOST.trim()}/pay`) {
    throw new Error('PASS_PAY_URL must be https://<API_HOST>/pay, on our own API host.');
  }
  const publicKey = env.SENDGRID_EVENT_PUBLIC_KEY?.trim();
  if (publicKey && !sendGridPublicKey(publicKey)) {
    throw new Error('SENDGRID_EVENT_PUBLIC_KEY is not a SendGrid verification key (base64, P-256).');
  }
  // PASS-2c: the extra addresses a test email may go to (Settings), if any: addresses only.
  const allow = (env.MAIL_TEST_ALLOW ?? '').split(',').map((a) => a.trim()).filter((a) => a.length > 0);
  if (allow.some((a) => !EMAIL.test(a))) throw new Error('MAIL_TEST_ALLOW must be a comma-separated list of email addresses.');
  if (value === 'off') return;
  const missing = ['SENDGRID_API_KEY', 'MAIL_FROM_ADDRESS', 'API_HOST', 'PASS_PAY_URL'].filter((name) => !env[name]?.trim());
  if (missing.length > 0) throw new Error(`MAIL_DELIVERY=${value} needs ${missing.join(', ')}.`);
  if (!EMAIL.test(env.MAIL_FROM_ADDRESS!.trim())) throw new Error('MAIL_FROM_ADDRESS is not an email address.');
  if (url !== `https://${env.API_HOST!.trim()}/pay`) {
    throw new Error('PASS_PAY_URL must be https://<API_HOST>/pay, on our own API host.');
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

  readonly delivery: MailDelivery;

  constructor() {
    assertMailConfig(process.env);
    this.delivery = mailDelivery(process.env);
    this.fromAddress = process.env.MAIL_FROM_ADDRESS?.trim() || null;
    this.payUrl = process.env.PASS_PAY_URL?.trim() || null;
    if (this.delivery !== 'off') {
      this.transport = new SendGridTransport(process.env.SENDGRID_API_KEY!.trim(), this.delivery === 'sendgrid-sandbox');
    }
  }

  /** True when a payment link can be emailed: a transport, a sender address and the pay page address. */
  canSend(): boolean {
    return this.transport !== null && this.fromAddress !== null && this.payUrl !== null;
  }

  /** True when any email can go out (a receipt needs no pay page). */
  canSendAny(): boolean {
    return this.transport !== null && this.fromAddress !== null;
  }

  /** One attempt only (the "mail" queue retries). Never throws; never logs the message. */
  async sendOnce(kind: string, message: MailMessage): Promise<MailResult> {
    if (!this.transport) return { ok: false, category: 'mail-off' };
    const answer = await this.attempt(message);
    if (answer.ok) this.logger.log(`Mail ${kind} ${message.ref}: accepted`);
    else this.logger.warn(`Mail ${kind} ${message.ref}: not sent (${answer.category})`);
    return answer;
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
