import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { SiteService } from '../site.service';
import { AuditService } from '../audit/audit.service';
import { GatewayRegistry } from '../gateways/payment-gateway';
import { MailService } from '../mail/mail.service';
import { passLinkEmail } from '../mail/pass-link-email';
import { PassesService } from './passes.service';
import { gatewayLabel, gatewayMinKobo, linkTokenHash, nairaText, newLinkToken } from './pass-links';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_REVOKE_NOTE = 200;

/** What the admin is told about the email, in plain words. */
export const EMAIL_FAILED_TEXT: Record<string, string> = {
  timeout: 'the mail service did not answer in time',
  'mail-off': 'email is turned off on this server',
  // PASS-2b: SendGrid's answers, in plain words (never SendGrid's own text).
  'refused-key': 'SendGrid refused our key (ask the server administrator)',
  'refused-request': 'SendGrid refused the message (check the sender address and the holder\'s email address)',
  'too-large': 'SendGrid refused the message as too large',
  'rate-limited': 'SendGrid asked us to slow down; try again in a minute',
  'sendgrid-error': 'SendGrid could not take it just now',
  unreachable: 'SendGrid could not be reached',
};

/**
 * PASS-2: the payment link, in the Admin Portal (ADMIN only; the controller
 * says so). Written new.
 *
 * Send: in ONE transaction (the pass row locked first, as every pass write),
 * any live link of the period is revoked (REPLACED), a new link is saved with
 * only its token's hash, an email_message row is saved SENDING, and the
 * action is audited. Then, after the commit, the email is sent in this
 * request: the plain token exists only here, in the email and in the holder's
 * browser; never in Redis, a queue, the database, a log or an error.
 *
 * The mail service answers:
 *   accepted  -> email ACCEPTED; the link works.
 *   refused   -> email FAILED and the link REVOKED (EMAIL_FAILED): nobody has
 *                it. The admin is told why and may send again.
 *   no answer -> (the process stopped between the commit and the send) the
 *                email stays SENDING; after 2 minutes the pass page shows it
 *                "not sent". The link stays live: it may have reached the
 *                holder (a crash after the mail service accepted it), and if
 *                it did not, nobody holds its token. It freezes the amount
 *                until the admin revokes it or sends a new one.
 */
@Injectable()
export class PassLinksService {
  private readonly logger = new Logger(PassLinksService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly site: SiteService,
    private readonly audit: AuditService,
    private readonly mail: MailService,
    private readonly passes: PassesService,
    private readonly gateways: GatewayRegistry,
  ) {}

  async send(passId: string, periodId: string, actorId: string) {
    const siteId = await this.site.getId();
    if (!UUID.test(passId)) throw new NotFoundException('Unknown pass');
    if (!UUID.test(periodId)) throw new NotFoundException('Unknown period');
    if (!this.mail.canSend()) throw new ConflictException('Email is turned off on this server: no payment link was made');
    // TERM-1 (O3): the link could not be paid while the card terminal is live and Pay online is in test mode.
    const refusal = this.gateways.onlineRefusal();
    if (refusal) throw new ConflictException(`${refusal} No payment link was made.`);

    const token = newLinkToken();
    const made = await this.prisma.$transaction(
      async (tx) => {
        const [pass] = await tx.$queryRaw<Array<{ plate: string; email: string; holder_name: string; cancelled: boolean }>>`
          SELECT plate, email, holder_name, cancelled_at IS NOT NULL AS cancelled
            FROM pass WHERE id = ${passId}::uuid AND site_id = ${siteId}::uuid FOR UPDATE`;
        if (!pass) throw new NotFoundException('Unknown pass');
        if (pass.cancelled) throw new ConflictException('This pass is cancelled');
        if (!pass.email) throw new ConflictException('This pass has no email address');
        const period = await tx.passPeriod.findFirst({ where: { id: periodId, passId }, select: { seq: true, status: true, amountKobo: true, months: true } });
        if (!period) throw new NotFoundException('Unknown period');
        if (period.status !== 'UNPAID') throw new ConflictException('This period is already paid');
        // PASS-2c: the minimum of the gateway the checkout will use (Monnify ₦20, Paystack ₦50).
        const provider = this.gateways.current().provider;
        if (period.amountKobo < gatewayMinKobo(provider)) {
          throw new ConflictException(`${gatewayLabel(provider)} takes at least ${nairaText(gatewayMinKobo(provider))}: this amount cannot be paid online`);
        }
        const pending = await tx.payment.findFirst({ where: { passPeriodId: periodId, status: 'PENDING' }, select: { id: true } });
        if (pending) throw new ConflictException('An online payment for this period is in progress: wait until it ends');

        const replaced = await tx.$queryRaw<Array<{ id: string }>>`
          UPDATE pass_pay_link SET revoked_at = now(), revoked_by = ${actorId}::uuid, revoked_reason = 'REPLACED'
           WHERE pass_period_id = ${periodId}::uuid AND revoked_at IS NULL AND used_at IS NULL
          RETURNING id::text AS id`;
        const link = await tx.passPayLink.create({
          data: { siteId, passPeriodId: periodId, tokenHash: linkTokenHash(token), createdById: actorId },
          select: { id: true, expiresAt: true },
        });
        const email = await tx.emailMessage.create({
          data: { siteId, passId, passPayLinkId: link.id, kind: 'PASS_LINK', status: 'SENDING' },
          select: { id: true },
        });
        await this.audit.record({
          client: tx,
          actorId,
          action: 'PASS_LINK_SENT',
          targetType: 'pass_pay_link',
          targetId: link.id,
          detail: {
            plate: pass.plate,
            periodSeq: period.seq,
            amountKobo: period.amountKobo,
            expiresAt: link.expiresAt.toISOString(),
            replaced: replaced.length > 0,
          },
        });
        return { linkId: link.id, emailId: email.id, pass, period };
      },
      { timeout: 15_000 },
    );

    const setting = await this.prisma.siteSetting.findUnique({
      where: { siteId },
      select: { displayName: true, receiptOrgName: true, receiptContactLine: true },
    });
    const message = passLinkEmail({
      ref: made.emailId,
      to: made.pass.email,
      fromAddress: this.mail.fromAddress!,
      market: setting?.receiptOrgName || setting?.displayName || 'Market parking',
      contactLine: setting?.receiptContactLine ?? null,
      holderName: made.pass.holder_name,
      plate: made.pass.plate,
      amountKobo: made.period.amountKobo,
      months: made.period.months,
      link: `${this.mail.payUrl}#${token}`,
    });
    const answer = await this.mail.send('PASS_LINK', message);

    if (answer.ok) {
      await this.prisma.emailMessage.update({
        where: { id: made.emailId },
        data: { status: 'ACCEPTED', providerMessageId: answer.messageId, attempts: answer.attempts },
      });
      return { pass: await this.passes.get(passId), email: { status: 'ACCEPTED' as const, message: 'Payment link emailed.' } };
    }

    // Refused: nobody has the link. It is revoked now, so it can never be used.
    await this.prisma.$transaction(async (tx) => {
      await tx.emailMessage.update({
        where: { id: made.emailId },
        data: { status: 'FAILED', errorCategory: answer.category, attempts: answer.attempts },
      });
      const stopped = await tx.$executeRaw`
        UPDATE pass_pay_link SET revoked_at = now(), revoked_reason = 'EMAIL_FAILED'
         WHERE id = ${made.linkId}::uuid AND revoked_at IS NULL AND used_at IS NULL`;
      if (stopped === 1) {
        await this.audit.record({
          client: tx,
          actorId,
          action: 'PASS_LINK_REVOKED',
          targetType: 'pass_pay_link',
          targetId: made.linkId,
          detail: { plate: made.pass.plate, periodSeq: made.period.seq, reason: 'EMAIL_FAILED' },
        });
      }
    });
    const why = EMAIL_FAILED_TEXT[answer.category] ?? 'the mail service refused it';
    return {
      pass: await this.passes.get(passId),
      email: { status: 'FAILED' as const, message: `Email not sent: ${why}. The link was stopped; nothing can be paid from it. Send again.` },
    };
  }

  /** "Revoke link": the period's live link (an expired one included) stops at once. Audited, with the optional note. */
  async revoke(passId: string, periodId: string, actorId: string, noteInput?: unknown) {
    const siteId = await this.site.getId();
    if (!UUID.test(passId)) throw new NotFoundException('Unknown pass');
    if (!UUID.test(periodId)) throw new NotFoundException('Unknown period');
    const note = typeof noteInput === 'string' ? noteInput.trim() : '';
    if (note.length > MAX_REVOKE_NOTE) throw new BadRequestException(`The note is at most ${MAX_REVOKE_NOTE} characters`);
    await this.prisma.$transaction(async (tx) => {
      const [pass] = await tx.$queryRaw<Array<{ plate: string }>>`
        SELECT plate FROM pass WHERE id = ${passId}::uuid AND site_id = ${siteId}::uuid FOR UPDATE`;
      if (!pass) throw new NotFoundException('Unknown pass');
      const period = await tx.passPeriod.findFirst({ where: { id: periodId, passId }, select: { seq: true } });
      if (!period) throw new NotFoundException('Unknown period');
      const stopped = await tx.$queryRaw<Array<{ id: string }>>`
        UPDATE pass_pay_link SET revoked_at = now(), revoked_by = ${actorId}::uuid, revoked_reason = 'ADMIN'
         WHERE pass_period_id = ${periodId}::uuid AND revoked_at IS NULL AND used_at IS NULL
        RETURNING id::text AS id`;
      if (stopped.length === 0) throw new ConflictException('No live payment link for this period');
      await this.audit.record({
        client: tx,
        actorId,
        action: 'PASS_LINK_REVOKED',
        targetType: 'pass_pay_link',
        targetId: stopped[0].id,
        detail: { plate: pass.plate, periodSeq: period.seq, reason: 'ADMIN', ...(note ? { note } : {}) },
      });
    });
    this.logger.log(`Pass ${passId}: payment link revoked by ${actorId}`);
    return this.passes.get(passId);
  }
}
