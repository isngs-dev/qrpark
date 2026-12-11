import type { INestApplication } from '@nestjs/common';
import { MailService, type MailMessage, type MailResult } from '../mail/mail.service';

/**
 * PASS-2: a fake mail transport, installed over the app's own MailService
 * (as the Paystack and Monnify fakes are). Nothing is sent anywhere. Without
 * it the app runs with MAIL_DELIVERY off: no payment link can be made.
 */
export interface FakeMail {
  sent: MailMessage[];
  /** What the "mail service" answers. Default: accepted. */
  answer: (message: MailMessage) => MailResult | Promise<MailResult>;
}

export const FAKE_PAY_URL = 'https://qrpark-api.test.invalid/pay';

export function installFakeMail(app: INestApplication): FakeMail {
  const mail = app.get(MailService);
  const fake: FakeMail = { sent: [], answer: () => ({ ok: true, messageId: `fake-${fake.sent.length}` }) };
  mail.transport = {
    send: async (message) => {
      fake.sent.push(message);
      return fake.answer(message);
    },
  };
  mail.fromAddress = 'passes@gsds.com.ng';
  mail.payUrl = FAKE_PAY_URL;
  mail.retryMs = 0;
  return fake;
}

/** The token in a link email (the part after "#"). */
export function tokenIn(message: MailMessage): string {
  const m = message.text.match(/\/pay#([A-Za-z0-9_-]+)/);
  if (!m) throw new Error('no link in the email');
  return m[1];
}
