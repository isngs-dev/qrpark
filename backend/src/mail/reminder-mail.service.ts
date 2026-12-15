import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Queue, Worker } from 'bullmq';
import { PrismaService } from '../prisma.service';
import { SiteService } from '../site.service';
import { redisConnection } from '../jobs/redis-connection';
import { MailService } from './mail.service';
import { passReminderEmail } from './pass-reminder-email';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const REMINDER_QUEUE = 'pass-reminders';
export const REMINDER_SCHEDULER_ID = 'pass-reminders';
/** Hourly, 09:00-18:00 Lagos (owner's decision 6, 2026-12-15). Lagos is UTC+1 all year. */
export const REMINDER_REPEAT = { pattern: '0 9-18 * * *', tz: 'Africa/Lagos' } as const;
export const REMINDER_ATTEMPTS = 5;
export const REMINDER_BACKOFF_MS = 30_000;
/** A reminder still SENDING with no try this long after it was made: its job was lost; the next run queues it again. */
export const REMINDER_LOST_MINUTES = 15;
/**
 * The answers that prove SendGrid did NOT take the message (anything but 202 is "not
 * accepted"), so trying again cannot make a second email. A timeout or no connection is
 * NOT here: SendGrid may have accepted it, so it is never tried again (owner's decision 3:
 * at most once).
 */
export const REMINDER_RETRYABLE: readonly string[] = ['rate-limited', 'sendgrid-error', 'refused-key'];
const NO_ANSWER: readonly string[] = ['timeout', 'unreachable'];

export type ReminderOutcome = 'accepted' | 'retry' | 'failed' | 'skipped' | 'nothing';

/**
 * PASS-4: the renewal reminder email, 7 days before a pass ends. Written new; the
 * queue's connection is the one the payment and mail jobs use.
 *
 *   run()   hourly 09:00-18:00 Lagos (REMINDER_REPEAT). Finds, on the DATABASE clock, every
 *           pass whose latest paid or imported period ends within 7 days (today included,
 *           never after the end: pass_reminder_due), not cancelled, with an email address,
 *           and no reminder row for that period yet. While email is on, ONE statement
 *           inserts their rows ON CONFLICT (pass_period_id) DO NOTHING: two runs at once, a
 *           restart or two api instances make one row per period (the unique key), and only
 *           the run whose insert landed queues it. While email is off nothing is made, so
 *           turning it on later still catches the window. One log line, counts only.
 *   send()  the job holds ONLY { emailId }; the message is rebuilt from the database. The
 *           worker re-checks (cancelled, renewed since, ended), then CLAIMS the try with a
 *           conditional update (attempts n -> n+1 only if still n and SENDING): the same job
 *           run twice (a stalled job after a crash) finds the claim taken and closes the row
 *           FAILED no-answer, sending nothing. Retried only on an answer proving SendGrid did
 *           not take it; a row that left SENDING never returns (the database refuses).
 */
@Injectable()
export class ReminderMailService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ReminderMailService.name);
  private queue: Queue | null = null;
  private worker: Worker | null = null;
  /** Tests may shorten it; production keeps 30 s. */
  backoffMs = REMINDER_BACKOFF_MS;

  constructor(
    private readonly prisma: PrismaService,
    private readonly site: SiteService,
    private readonly mail: MailService,
  ) {}

  async onModuleInit() {
    if (process.env.DISABLE_JOBS === '1') return;
    await this.startQueue();
  }

  /** Starts the queue, its worker and the hourly scheduler (tests call it with jobs otherwise off). */
  async startQueue(options: { schedule?: boolean } = {}) {
    const connection = redisConnection();
    this.queue = new Queue(REMINDER_QUEUE, { connection });
    this.worker = new Worker(
      REMINDER_QUEUE,
      async (job) => {
        if (job.name === 'run') return this.run();
        if (job.name !== 'send') return undefined;
        const outcome = await this.send(String(job.data?.emailId ?? ''), job.attemptsMade);
        // Thrown so BullMQ tries again later; only our own fixed words.
        if (outcome === 'retry') throw new Error('reminder not sent yet');
        return outcome;
      },
      { connection },
    );
    this.worker.on('failed', (job) => this.logger.warn(`Reminder job ${job?.name} ${job?.id}: attempt ${job?.attemptsMade} not done`));
    if (options.schedule !== false) {
      await this.queue.upsertJobScheduler(REMINDER_SCHEDULER_ID, { ...REMINDER_REPEAT }, { name: 'run', opts: { removeOnComplete: true, removeOnFail: 50 } });
    }
  }

  async onModuleDestroy() {
    await this.worker?.close().catch(() => undefined);
    await this.queue?.close().catch(() => undefined);
    this.worker = null;
    this.queue = null;
  }

  /** The send job's options: what this queue promises (tested). */
  jobOptions(emailId: string) {
    return {
      jobId: `reminder-${emailId}`,
      attempts: REMINDER_ATTEMPTS,
      backoff: { type: 'exponential' as const, delay: this.backoffMs },
      removeOnComplete: true,
      removeOnFail: 50,
    };
  }

  /**
   * One run. Returns the counts it logged; the ids are for tests and the queue only.
   * due    = periods in the window with no reminder row yet (before this run's insert)
   * queued = rows this run made, plus lost rows it queued again
   */
  async run(): Promise<{ due: number; queued: number; ids: string[] }> {
    const siteId = await this.site.getId();
    const sending = this.mail.canSendAny();
    const [row] = await this.prisma.$queryRaw<Array<{ due: number; ids: string[] }>>`
      WITH latest AS (
        SELECT DISTINCT ON (pp.pass_id) pp.id, pp.pass_id, pp.site_id, pp.end_date
          FROM pass_period pp JOIN pass p ON p.id = pp.pass_id
         WHERE pp.site_id = ${siteId}::uuid AND pp.status::text IN ('PAID', 'IMPORTED') AND pp.end_date IS NOT NULL
           AND p.cancelled_at IS NULL
         ORDER BY pp.pass_id, pp.end_date DESC, pp.seq DESC
      ), due AS (
        SELECT l.* FROM latest l JOIN pass p ON p.id = l.pass_id
         WHERE pass_reminder_due(l.end_date, now()) AND coalesce(btrim(p.email), '') <> ''
           AND NOT EXISTS (SELECT 1 FROM email_message m WHERE m.pass_period_id = l.id)
      ), made AS (
        INSERT INTO email_message (id, site_id, pass_id, pass_period_id, kind, status, attempts, updated_at)
        SELECT gen_random_uuid(), d.site_id, d.pass_id, d.id, 'PASS_REMINDER', 'SENDING', 0, now()
          FROM due d WHERE ${sending}
        ON CONFLICT (pass_period_id) DO NOTHING
        RETURNING id
      )
      SELECT (SELECT count(*) FROM due)::int AS due, coalesce((SELECT array_agg(id::text) FROM made), '{}') AS ids`;
    const ids = [...row.ids];
    if (sending) {
      // A row made by an earlier run whose job never ran (the server stopped between the
      // insert and the queue): queued again, under the same job id. Never one with a try made.
      const lost = await this.prisma.$queryRaw<Array<{ id: string }>>`
        SELECT id::text FROM email_message
         WHERE site_id = ${siteId}::uuid AND kind::text = 'PASS_REMINDER' AND status::text = 'SENDING' AND attempts = 0
           AND created_at < now() - make_interval(mins => ${REMINDER_LOST_MINUTES}::int)`;
      for (const l of lost) if (!ids.includes(l.id)) ids.push(l.id);
    }
    let queued = 0;
    for (const id of ids) if (await this.enqueue(id)) queued += 1;
    // Counts only: never an address, a name, a plate or a token.
    this.logger.log(`pass-reminders: due=${row.due} queued=${queued}`);
    return { due: row.due, queued, ids };
  }

  private async enqueue(emailId: string): Promise<boolean> {
    if (!this.queue) return false;
    try {
      await this.queue.add('send', { emailId }, this.jobOptions(emailId));
      return true;
    } catch {
      this.logger.error(`Mail PASS_REMINDER ${emailId}: could not be queued; the next run queues it again`);
      return false;
    }
  }

  /**
   * One try for a reminder row still SENDING ([attemptsMade] tries before this one, as
   * BullMQ counts them). Never throws: the worker turns 'retry' into BullMQ's retry.
   */
  async send(emailId: string, attemptsMade: number): Promise<ReminderOutcome> {
    if (!UUID.test(emailId)) return 'nothing';
    const [r] = await this.prisma.$queryRaw<
      Array<{
        site_id: string; email: string | null; holder_name: string; plate_norm: string; cancelled: boolean;
        end_date: Date; latest: boolean; due: boolean; ended: boolean;
      }>
    >`
      SELECT m.site_id::text, p.email, p.holder_name, p.plate_norm, (p.cancelled_at IS NOT NULL) AS cancelled, pp.end_date,
             NOT EXISTS (SELECT 1 FROM pass_period o
                          WHERE o.pass_id = pp.pass_id AND o.id <> pp.id AND o.status::text IN ('PAID', 'IMPORTED')
                            AND o.end_date > pp.end_date) AS latest,
             pass_reminder_due(pp.end_date, now()) AS due,
             (lagos_today() > pp.end_date) AS ended
        FROM email_message m
        JOIN pass p ON p.id = m.pass_id
        JOIN pass_period pp ON pp.id = m.pass_period_id
       WHERE m.id = ${emailId}::uuid AND m.kind::text = 'PASS_REMINDER' AND m.status::text = 'SENDING'`;
    if (!r) return 'nothing';
    const skip = r.cancelled ? 'cancelled' : !r.latest ? 'renewed' : r.ended || !r.due ? 'ended' : !r.email?.trim() ? 'no-address' : !this.mail.canSendAny() ? 'mail-off' : null;
    if (skip) {
      await this.close(emailId, 'NOT_SENT', skip);
      return 'skipped';
    }
    // The claim: this try, and only this try, may call SendGrid.
    const claimed = await this.prisma.$executeRaw`
      UPDATE email_message SET attempts = attempts + 1, updated_at = now()
       WHERE id = ${emailId}::uuid AND status::text = 'SENDING' AND attempts = ${attemptsMade}::int`;
    if (claimed !== 1) {
      // Another run of this job made this try (and may have sent it): never a second send.
      await this.close(emailId, 'FAILED', 'no-answer');
      return 'failed';
    }
    const setting = await this.prisma.siteSetting.findUnique({
      where: { siteId: r.site_id },
      select: { displayName: true, receiptOrgName: true, receiptContactLine: true },
    });
    const message = passReminderEmail({
      ref: emailId,
      to: r.email!.trim(),
      fromAddress: this.mail.fromAddress!,
      market: setting?.receiptOrgName || setting?.displayName || 'Market parking',
      contactLine: setting?.receiptContactLine ?? null,
      holderName: r.holder_name,
      plateNorm: r.plate_norm,
      endDate: r.end_date,
    });
    const answer = await this.mail.sendOnce('PASS_REMINDER', message);
    if (answer.ok) {
      await this.prisma.emailMessage.update({ where: { id: emailId }, data: { status: 'ACCEPTED', providerMessageId: answer.messageId, errorCategory: null } });
      return 'accepted';
    }
    if (NO_ANSWER.includes(answer.category)) {
      await this.close(emailId, 'FAILED', 'no-answer');
      return 'failed';
    }
    const retry = REMINDER_RETRYABLE.includes(answer.category) && attemptsMade + 1 < REMINDER_ATTEMPTS;
    if (retry) {
      await this.prisma.emailMessage.update({ where: { id: emailId }, data: { errorCategory: answer.category } });
      return 'retry';
    }
    await this.close(emailId, 'FAILED', answer.category);
    this.logger.error(`Mail PASS_REMINDER ${emailId}: not sent (${answer.category})`);
    return 'failed';
  }

  private async close(emailId: string, status: 'FAILED' | 'NOT_SENT', category: string) {
    await this.prisma.emailMessage.updateMany({ where: { id: emailId, status: 'SENDING' }, data: { status, errorCategory: category } });
  }
}
