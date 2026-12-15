import { BadRequestException, HttpException, HttpStatus, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { SiteService } from '../site.service';
import { AuditService } from '../audit/audit.service';
import { RedisService } from '../redis.service';
import { EMAIL_FAILED_TEXT } from '../passes/pass-links.service';
import { MailService, mailDelivery, type MailMessage } from './mail.service';
import { passReminderEmail } from './pass-reminder-email';

/**
 * PASS-2c: the admin's "Send test email" (Settings). Written new.
 *
 * ONE fixed message: no pass, no link, no token, no name, no amount. To ONE
 * address the admin types, accepted only if it is on our own sending domain
 * (the part after "@" in MAIL_FROM_ADDRESS) or listed in MAIL_TEST_ALLOW (set
 * by the server administrator, not in the portal). Admin accounts have no
 * email address (usernames only), and any other address is refused without
 * being echoed, so the button cannot be used to mail strangers.
 *
 * Limits (Redis, fail closed): TEST_PER_ADMIN_PER_HOUR per admin per hour,
 * TEST_PER_SITE_PER_DAY per site per Lagos day. Every click is audited
 * (MAIL_TEST_SENT with the address and the result: sent, refused or off).
 * The address, the subject and the body are never in a log line.
 *
 * The result is honest: "sent" means SendGrid accepted it; delivery is shown
 * when SendGrid's signed event arrives (email_message MAIL_TEST row).
 */

/**
 * PASS-4: what the test email holds. TEST: the fixed test message. REMINDER: the real
 * renewal reminder text with SAMPLE data (a sample name, a sample plate masked, an end
 * date 5 days ahead), so the reminder can be seen in an inbox before any pass is due. Both
 * go through the same allow-list and limits, as kind MAIL_TEST: no pass is touched and no
 * PASS_REMINDER row is made.
 */
export const TEST_SAMPLES = ['TEST', 'REMINDER'] as const;
export type TestSample = (typeof TEST_SAMPLES)[number];
export const SAMPLE_HOLDER = 'Sample Holder';
export const SAMPLE_PLATE_NORM = 'ABC123XY';

export const TEST_PER_ADMIN_PER_HOUR = 3;
export const TEST_PER_SITE_PER_DAY = 10;
const EMAIL = /^[^\s@<>",;]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

const COUNT = `
local c = redis.call('INCR', KEYS[1])
if redis.call('PTTL', KEYS[1]) < 0 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return c
`;

/** The domain test emails may go to (the sender's: MAIL_FROM_ADDRESS), and the extra addresses the server allows. */
export function testRecipients(fromAddress: string | null, env: NodeJS.ProcessEnv): { domain: string | null; allowed: string[] } {
  const from = fromAddress?.trim().toLowerCase() ?? '';
  const domain = from.includes('@') ? from.slice(from.lastIndexOf('@') + 1) : null;
  const allowed = (env.MAIL_TEST_ALLOW ?? '')
    .split(',')
    .map((a) => a.trim().toLowerCase())
    .filter((a) => a.length > 0);
  return { domain: domain || null, allowed };
}

/** True when a test email may go to this (already lower-cased) address. */
export function testRecipientAllowed(to: string, fromAddress: string | null, env: NodeJS.ProcessEnv): boolean {
  const { domain, allowed } = testRecipients(fromAddress, env);
  if (allowed.includes(to)) return true;
  return domain !== null && to.slice(to.lastIndexOf('@') + 1) === domain;
}

export const TEST_REFUSED_TEXT =
  'Test emails go only to addresses on our own sending domain, or to the addresses the server administrator allowed. Nothing was sent.';

/** The fixed test message: no pass, no link, no token. */
export function mailTestMessage(input: { ref: string; to: string; fromAddress: string; market: string }): MailMessage {
  const text = [
    'This is a test email from the parking Admin Portal.',
    '',
    'No action is needed. It proves that mail from this server reaches this inbox.',
    '',
    input.market,
  ].join('\n');
  const html =
    '<!doctype html><html><body style="font-family:sans-serif;font-size:15px;line-height:1.5">' +
    text
      .split('\n\n')
      .map((p) => `<p>${p.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)}</p>`)
      .join('') +
    '</body></html>';
  return { ref: input.ref, to: input.to, fromAddress: input.fromAddress, fromName: input.market, subject: `Test email from ${input.market}`, text, html };
}

@Injectable()
export class MailTestService {
  private readonly logger = new Logger(MailTestService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly site: SiteService,
    private readonly audit: AuditService,
    private readonly redis: RedisService,
    private readonly mail: MailService,
  ) {}

  /** What the Settings card shows: the mode, where tests may go, and the latest test's status. */
  async status() {
    const siteId = await this.site.getId();
    const { domain, allowed } = testRecipients(this.mail.fromAddress, process.env);
    const allowedCount = allowed.length;
    const [last] = await this.prisma.$queryRaw<Array<{ id: string; status: string; at: Date; stale: boolean; error: string | null }>>`
      SELECT id::text AS id, status::text AS status, updated_at AS at, error_category AS error,
             (status::text = 'SENDING' AND created_at < now() - interval '2 minutes') AS stale
        FROM email_message WHERE site_id = ${siteId}::uuid AND kind::text = 'MAIL_TEST'
       ORDER BY created_at DESC LIMIT 1`;
    return {
      mailDelivery: mailDelivery(process.env),
      domain,
      allowedCount,
      perAdminPerHour: TEST_PER_ADMIN_PER_HOUR,
      perSitePerDay: TEST_PER_SITE_PER_DAY,
      last: last ? { status: last.stale ? 'NO_ANSWER' : last.status, at: last.at, error: last.error } : null,
    };
  }

  private async within(key: string, ms: number, limit: number): Promise<boolean> {
    try {
      return Number(await this.redis.connection().eval(COUNT, 1, key, ms)) <= limit;
    } catch {
      throw new ServiceUnavailableException('Redis is not available: nothing was sent. Try again in a moment.');
    }
  }

  async send(toInput: unknown, actorId: string, device: string, sample: TestSample = 'TEST') {
    const siteId = await this.site.getId();
    const delivery = mailDelivery(process.env);
    const record = (to: string | null, result: string, emailId?: string) =>
      this.audit.record({
        actorId,
        action: 'MAIL_TEST_SENT',
        targetType: emailId ? 'email_message' : 'site',
        targetId: emailId ?? siteId,
        detail: { ...(to ? { to } : {}), result, device, ...(sample === 'REMINDER' ? { sample: 'REMINDER' } : {}) },
      });

    const to = typeof toInput === 'string' ? toInput.trim().toLowerCase() : '';
    if (to.length === 0 || to.length > 254 || !EMAIL.test(to)) throw new BadRequestException('That is not an email address.');

    if (!this.mail.canSendAny()) {
      // Nothing is sent, so no address is kept either.
      await record(null, 'off');
      return { result: 'off' as const, message: 'Email is off on this server (MAIL_DELIVERY=off): nothing was sent.' };
    }
    // Never echoed: a refused address appears nowhere, not even in the audit row.
    if (!testRecipientAllowed(to, this.mail.fromAddress, process.env)) {
      await record(null, 'refused-recipient');
      throw new BadRequestException(TEST_REFUSED_TEXT);
    }
    const hour = Math.floor(Date.now() / HOUR_MS);
    const day = Math.floor(Date.now() / DAY_MS);
    if (!(await this.within(`mail-test:admin:${actorId}:${hour}`, HOUR_MS, TEST_PER_ADMIN_PER_HOUR))) {
      throw new HttpException(`Too many test emails: at most ${TEST_PER_ADMIN_PER_HOUR} an hour each. Try again later.`, HttpStatus.TOO_MANY_REQUESTS);
    }
    if (!(await this.within(`mail-test:site:${siteId}:${day}`, DAY_MS, TEST_PER_SITE_PER_DAY))) {
      throw new HttpException(`Too many test emails today: at most ${TEST_PER_SITE_PER_DAY} a day. Try again tomorrow.`, HttpStatus.TOO_MANY_REQUESTS);
    }

    const row = await this.prisma.emailMessage.create({ data: { siteId, passId: null, kind: 'MAIL_TEST', status: 'SENDING' }, select: { id: true } });
    const setting = await this.prisma.siteSetting.findUnique({ where: { siteId }, select: { displayName: true, receiptOrgName: true } });
    const market = setting?.receiptOrgName || setting?.displayName || 'Market parking';
    let message: MailMessage;
    if (sample === 'REMINDER') {
      // The end date on the database's clock: the Lagos date 5 days from today.
      const [d] = await this.prisma.$queryRaw<Array<{ end_date: Date }>>`SELECT (lagos_today() + 5) AS end_date`;
      const contact = await this.prisma.siteSetting.findUnique({ where: { siteId }, select: { receiptContactLine: true } });
      message = passReminderEmail({
        ref: row.id, to, fromAddress: this.mail.fromAddress!, market, contactLine: contact?.receiptContactLine ?? null,
        holderName: SAMPLE_HOLDER, plateNorm: SAMPLE_PLATE_NORM, endDate: d.end_date,
      });
    } else {
      message = mailTestMessage({ ref: row.id, to, fromAddress: this.mail.fromAddress!, market });
    }
    const answer = await this.mail.send('MAIL_TEST', message);
    if (answer.ok) {
      await this.prisma.emailMessage.update({ where: { id: row.id }, data: { status: 'ACCEPTED', providerMessageId: answer.messageId, attempts: answer.attempts } });
      await record(to, 'sent', row.id);
      return {
        result: 'sent' as const,
        emailId: row.id,
        message:
          delivery === 'sendgrid-sandbox'
            ? 'Sandbox mode: SendGrid checked the message and accepted it, but delivers nothing.'
            : 'SendGrid accepted it. Delivery is shown below when SendGrid reports it.',
      };
    }
    await this.prisma.emailMessage.update({ where: { id: row.id }, data: { status: 'FAILED', errorCategory: answer.category, attempts: answer.attempts } });
    await record(to, 'refused', row.id);
    this.logger.warn(`Mail test ${row.id}: not sent (${answer.category})`);
    return { result: 'refused' as const, emailId: row.id, message: `Not sent: ${EMAIL_FAILED_TEXT[answer.category] ?? 'the mail service refused it'}.` };
  }
}
