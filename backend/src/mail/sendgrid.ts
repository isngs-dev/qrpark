import { isTestRun } from '../config/test-run';
import type { MailMessage, MailResult, MailTransport } from './mail.service';

/**
 * PASS-2b: SendGrid's v3 Mail Send API, one HTTPS POST with Node's own fetch
 * (no new dependency). Written new, from SendGrid's API reference
 * (https://www.twilio.com/docs/sendgrid/api-reference/mail-send/mail-send):
 * POST https://api.sendgrid.com/v3/mail/send, 202 Accepted on success.
 *
 *   - Every message turns click, open, subscription and Google Analytics
 *     tracking OFF in the message itself, so an account setting can never
 *     rewrite the payment link (its token travels after "#").
 *   - "sendgrid-sandbox" sets mail_settings.sandbox_mode: SendGrid validates
 *     the message and delivers nothing.
 *   - custom_args { m: <our email_message id> }: SendGrid's signed events name
 *     the message by our id, never by the address.
 *
 * It REFUSES to call out (no request is made) when the address is not
 * https://api.sendgrid.com, or in a test run with the real fetch: tests may
 * only use an injected fake.
 *
 * The key is only ever put in the Authorization header. Nothing here logs;
 * only a short fixed category comes back on failure, never SendGrid's text.
 */
export const SENDGRID_SEND_URL = 'https://api.sendgrid.com/v3/mail/send';
export const SENDGRID_HOST = 'api.sendgrid.com';
const MESSAGE_ID = /^[A-Za-z0-9_.-]{1,128}$/;

export function sendGridBody(message: MailMessage, sandbox: boolean) {
  return {
    personalizations: [{ to: [{ email: message.to }], custom_args: { m: message.ref } }],
    from: { email: message.fromAddress, name: message.fromName },
    subject: message.subject,
    content: [
      { type: 'text/plain', value: message.text },
      { type: 'text/html', value: message.html },
    ],
    mail_settings: { sandbox_mode: { enable: sandbox } },
    tracking_settings: {
      click_tracking: { enable: false, enable_text: false },
      open_tracking: { enable: false },
      subscription_tracking: { enable: false },
      ganalytics: { enable: false },
    },
  };
}

/** SendGrid's answer as a short fixed category (never its own text). */
export function sendGridCategory(status: number): string {
  if (status === 401 || status === 403) return 'refused-key';
  if (status === 400) return 'refused-request';
  if (status === 413) return 'too-large';
  if (status === 429) return 'rate-limited';
  if (status >= 500) return 'sendgrid-error';
  return 'refused';
}

export class SendGridTransport implements MailTransport {
  constructor(
    private readonly apiKey: string,
    private readonly sandbox: boolean,
    private readonly env: NodeJS.ProcessEnv = process.env,
    /** Tests only: a fake fetch. Without it the real fetch is used, and never in a test run. */
    private readonly fetchImpl?: typeof fetch,
    readonly url: string = SENDGRID_SEND_URL,
    private readonly timeoutMs = 10_000,
  ) {}

  async send(message: MailMessage): Promise<MailResult> {
    let target: URL;
    try {
      target = new URL(this.url);
    } catch {
      return { ok: false, category: 'not-sendgrid' };
    }
    if (target.protocol !== 'https:' || target.hostname !== SENDGRID_HOST || target.port !== '') {
      return { ok: false, category: 'not-sendgrid' };
    }
    if (!this.fetchImpl && isTestRun(this.env)) return { ok: false, category: 'test-run' };
    const doFetch = this.fetchImpl ?? globalThis.fetch;
    let response: Response;
    try {
      response = await doFetch(target.toString(), {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(sendGridBody(message, this.sandbox)),
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      // The error may quote the request: it is never kept.
      return { ok: false, category: 'unreachable' };
    }
    if (response.status !== 202) return { ok: false, category: sendGridCategory(response.status) };
    const id = response.headers.get('x-message-id');
    return { ok: true, messageId: id && MESSAGE_ID.test(id) ? id : null };
  }
}
