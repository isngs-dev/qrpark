import { ConflictException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { Queue, Worker } from 'bullmq';
import { PrismaService } from '../prisma.service';
import { SiteService } from '../site.service';
import { AuditService } from '../audit/audit.service';
import { redisConnection } from '../jobs/redis-connection';
import { MailService } from './mail.service';
import { passReceiptEmail } from './pass-receipt-email';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAIL_QUEUE = 'mail';
export const RECEIPT_ATTEMPTS = 5;
export const RECEIPT_BACKOFF_MS = 30_000;
/**
 * A receipt still SENDING this long after it was queued has outlived every
 * retry (30 s + 60 s + 120 s + 240 s, with each try's 10 s): the job was lost
 * (the server stopped before it was queued). The pass page shows it "not
 * sent" and offers "Send receipt again".
 */
export const RECEIPT_ANSWER_MINUTES = 15;
/** A receipt in one of these may be sent again by an admin. */
export const RECEIPT_RESENDABLE = ['FAILED', 'BOUNCED', 'DROPPED', 'NOT_SENT'] as const;

export type ReceiptOutcome = 'accepted' | 'retry' | 'failed' | 'nothing';

/**
 * PASS-2b: the pass receipt email, through the BullMQ queue "mail". Written
 * new; the queue's connection is the one the payment jobs use.
 *
 *   - Made in the SAME transaction that makes the period PAID online: an
 *     email_message row PASS_RECEIPT for the payment, SENDING (or NOT_SENT
 *     while mail is off: nothing is sent). After the commit one job is queued.
 *   - The job holds ONLY { paymentId }. The message is rebuilt from the
 *     database at send time: no address, text, token or QR in Redis.
 *   - 5 attempts, exponential backoff from 30 s. After the 5th failure the
 *     row is FAILED; the pass page shows "Receipt email not sent" and an admin
 *     may "Send receipt again" (audited PASS_RECEIPT_EMAIL_RESENT).
 *   - Receipts are for ONLINE payments (the pay link). Cash is confirmed at
 *     the office, where the holder collects the sticker.
 */
@Injectable()
export class ReceiptMailService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ReceiptMailService.name);
  private queue: Queue | null = null;
  private worker: Worker | null = null;
  /** Tests may shorten it; production keeps 30 s. */
  backoffMs = RECEIPT_BACKOFF_MS;

  constructor(
    private readonly prisma: PrismaService,
    private readonly site: SiteService,
    private readonly audit: AuditService,
    private readonly mail: MailService,
  ) {}

  async onModuleInit() {
    if (process.env.DISABLE_JOBS === '1') return;
    this.startQueue();
  }

  /** Starts the queue and its worker (tests call it with jobs otherwise off). */
  startQueue() {
    const connection = redisConnection();
    this.queue = new Queue(MAIL_QUEUE, { connection });
    this.worker = new Worker(
      MAIL_QUEUE,
      async (job) => {
        if (job.name !== 'receipt') return undefined;
        const outcome = await this.process(String(job.data?.paymentId ?? ''), job.attemptsMade);
        // Thrown so BullMQ tries again later; only our own fixed words.
        if (outcome === 'retry') throw new Error('receipt not sent yet');
        return outcome;
      },
      { connection },
    );
    this.worker.on('failed', (job) => this.logger.warn(`Mail job ${job?.name} ${job?.id}: attempt ${job?.attemptsMade} not sent`));
  }

  async onModuleDestroy() {
    await this.worker?.close().catch(() => undefined);
    await this.queue?.close().catch(() => undefined);
    this.worker = null;
    this.queue = null;
  }

  /** The job's options: what this queue promises (tested). */
  jobOptions(emailId: string) {
    return {
      jobId: `receipt-${emailId}`,
      attempts: RECEIPT_ATTEMPTS,
      backoff: { type: 'exponential' as const, delay: this.backoffMs },
      removeOnComplete: true,
      removeOnFail: 50,
    };
  }

  /**
   * In the settling transaction: the receipt row for an online pass payment
   * just made SUCCESS. Returns the row id to queue after the commit, or null
   * (no address on the pass, or mail off: recorded NOT_SENT).
   */
  async prepare(tx: Prisma.TransactionClient, siteId: string, passId: string, paymentId: string): Promise<string | null> {
    const pass = await tx.pass.findUniqueOrThrow({ where: { id: passId }, select: { email: true } });
    if (!pass.email) return null;
    const sending = this.mail.canSendAny();
    const row = await tx.emailMessage.create({
      data: { siteId, passId, paymentId, kind: 'PASS_RECEIPT', status: sending ? 'SENDING' : 'NOT_SENT', errorCategory: sending ? null : 'mail-off' },
      select: { id: true },
    });
    return sending ? row.id : null;
  }

  /** After the commit. A lost job leaves the row SENDING: shown "not sent" after RECEIPT_ANSWER_MINUTES. */
  async enqueue(paymentId: string, emailId: string): Promise<void> {
    if (!this.queue) return;
    try {
      await this.queue.add('receipt', { paymentId }, this.jobOptions(emailId));
    } catch {
      this.logger.error(`Mail PASS_RECEIPT ${emailId}: could not be queued; the pass page offers to send it again`);
    }
  }

  /**
   * One try for the payment's receipt now SENDING ([attemptsMade] tries before
   * this one). Never throws: the worker turns 'retry' into BullMQ's retry.
   */
  async process(paymentId: string, attemptsMade: number): Promise<ReceiptOutcome> {
    if (!UUID.test(paymentId)) return 'nothing';
    const email = await this.prisma.emailMessage.findFirst({
      where: { paymentId, kind: 'PASS_RECEIPT', status: 'SENDING' },
      orderBy: { createdAt: 'desc' },
      select: { id: true, siteId: true, attempts: true },
    });
    if (!email) return 'nothing';
    const payment = await this.prisma.payment.findUniqueOrThrow({
      where: { id: paymentId },
      select: {
        amountKobo: true, method: true, paidAt: true, reference: true, status: true,
        passPeriod: { select: { startDate: true, endDate: true, pass: { select: { email: true, holderName: true, plate: true } } } },
      },
    });
    const period = payment.passPeriod;
    if (payment.status !== 'SUCCESS' || !period?.startDate || !period.endDate || !payment.paidAt || !period.pass.email
      || (payment.method !== 'CARD' && payment.method !== 'TRANSFER')) {
      await this.prisma.emailMessage.update({ where: { id: email.id }, data: { status: 'FAILED', errorCategory: 'not-receiptable' } });
      return 'failed';
    }
    const setting = await this.prisma.siteSetting.findUnique({
      where: { siteId: email.siteId },
      select: { displayName: true, receiptOrgName: true, receiptContactLine: true },
    });
    if (!this.mail.canSendAny()) {
      await this.prisma.emailMessage.update({ where: { id: email.id }, data: { status: 'NOT_SENT', errorCategory: 'mail-off' } });
      return 'failed';
    }
    const message = passReceiptEmail({
      ref: email.id,
      to: period.pass.email,
      fromAddress: this.mail.fromAddress!,
      market: setting?.receiptOrgName || setting?.displayName || 'Market parking',
      contactLine: setting?.receiptContactLine ?? null,
      holderName: period.pass.holderName,
      plate: period.pass.plate,
      amountKobo: payment.amountKobo,
      method: payment.method,
      paidAt: payment.paidAt,
      reference: payment.reference,
      startDate: period.startDate,
      endDate: period.endDate,
    });
    const answer = await this.mail.sendOnce('PASS_RECEIPT', message);
    const attempts = Math.max(email.attempts, attemptsMade + 1);
    if (answer.ok) {
      await this.prisma.emailMessage.update({
        where: { id: email.id },
        data: { status: 'ACCEPTED', providerMessageId: answer.messageId, attempts, errorCategory: null },
      });
      return 'accepted';
    }
    const last = attemptsMade + 1 >= RECEIPT_ATTEMPTS;
    await this.prisma.emailMessage.update({
      where: { id: email.id },
      data: { attempts, errorCategory: answer.category, ...(last ? { status: 'FAILED' as const } : {}) },
    });
    if (last) {
      this.logger.error(`Mail PASS_RECEIPT ${email.id}: not sent after ${RECEIPT_ATTEMPTS} attempts (${answer.category})`);
      return 'failed';
    }
    return 'retry';
  }

  /**
   * "Send receipt again" (ADMIN): for the period's online payment whose latest
   * receipt FAILED, BOUNCED, DROPPED, was NOT_SENT, or is still SENDING after
   * RECEIPT_ANSWER_MINUTES. A new row SENDING, audited, then queued.
   */
  async resend(passId: string, periodId: string, actorId: string): Promise<{ emailId: string; paymentId: string }> {
    const siteId = await this.site.getId();
    if (!UUID.test(passId)) throw new NotFoundException('Unknown pass');
    if (!UUID.test(periodId)) throw new NotFoundException('Unknown period');
    if (!this.mail.canSendAny()) throw new ConflictException('Email is turned off on this server: nothing can be sent');
    const made = await this.prisma.$transaction(async (tx) => {
      const [pass] = await tx.$queryRaw<Array<{ plate: string; email: string | null }>>`
        SELECT plate, email FROM pass WHERE id = ${passId}::uuid AND site_id = ${siteId}::uuid FOR UPDATE`;
      if (!pass) throw new NotFoundException('Unknown pass');
      if (!pass.email) throw new ConflictException('This pass has no email address');
      const period = await tx.passPeriod.findFirst({ where: { id: periodId, passId }, select: { seq: true, paidPaymentId: true } });
      if (!period) throw new NotFoundException('Unknown period');
      const payment = period.paidPaymentId
        ? await tx.payment.findUnique({ where: { id: period.paidPaymentId }, select: { id: true, method: true } })
        : null;
      if (!payment || (payment.method !== 'CARD' && payment.method !== 'TRANSFER')) {
        throw new ConflictException('This period was not paid online: there is no receipt email');
      }
      const [latest] = await tx.$queryRaw<Array<{ status: string; stale: boolean }>>`
        SELECT status::text AS status, (created_at < now() - make_interval(mins => ${RECEIPT_ANSWER_MINUTES}::int)) AS stale
          FROM email_message WHERE payment_id = ${payment.id}::uuid AND kind = 'PASS_RECEIPT'
         ORDER BY created_at DESC LIMIT 1`;
      const allowed = !latest || (RECEIPT_RESENDABLE as readonly string[]).includes(latest.status) || (latest.status === 'SENDING' && latest.stale);
      if (!allowed) throw new ConflictException('The receipt email is sent or still being sent');
      const row = await tx.emailMessage.create({
        data: { siteId, passId, paymentId: payment.id, kind: 'PASS_RECEIPT', status: 'SENDING' },
        select: { id: true },
      });
      // An older row still SENDING is closed, so the queue sends only the new one.
      await tx.emailMessage.updateMany({
        where: { paymentId: payment.id, kind: 'PASS_RECEIPT', status: 'SENDING', id: { not: row.id } },
        data: { status: 'FAILED', errorCategory: 'replaced' },
      });
      await this.audit.record({
        client: tx,
        actorId,
        action: 'PASS_RECEIPT_EMAIL_RESENT',
        targetType: 'email_message',
        targetId: row.id,
        detail: { plate: pass.plate, periodSeq: period.seq },
      });
      return { emailId: row.id, paymentId: payment.id };
    });
    await this.enqueue(made.paymentId, made.emailId);
    this.logger.log(`Mail PASS_RECEIPT ${made.emailId}: queued again by ${actorId}`);
    return made;
  }
}
