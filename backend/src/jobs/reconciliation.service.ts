import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Queue, Worker, type ConnectionOptions } from 'bullmq';
import { PrismaService } from '../prisma.service';
import { SiteService } from '../site.service';
import { GATEWAY_PAYMENTS, SettlementService } from '../payments/settlement.service';
import { GatewayRegistry } from '../gateways/payment-gateway';
import {
  LATE_CHECK_MINUTES,
  MONNIFY_LATE_UNTIL_MINUTES,
  PAYSTACK_PASS_LATE_HOURS,
  PAYSTACK_PASS_RECHECK_MINUTES,
  TERMINAL_DELIVERY_DELAYS_MS,
  TERMINAL_LATE_HOURS,
  TERMINAL_RECHECK_MINUTES,
} from './verify-schedule';
import { redisConnection } from './redis-connection';

/**
 * Two background jobs, both of which change a payment ONLY from Paystack's
 * answer (SettlementService.verifyAndApply):
 *
 *   verify   delayed checks after a payment starts, all inside the payment
 *            window (verify-schedule.ts): 20, 45, 90, 150 and 240 s for a
 *            webhook that never came, plus 3 s first when Paystack did not
 *            answer the start. Each is its own job (the delay is in the id).
 *   sweep    every 2 minutes, every PENDING payment older than 20 s, so a
 *            lost webhook resolves and an unpaid one is ABANDONED once past
 *            the payment window.
 *
 * TERM-1 adds "delivery": did the card terminal receive the push. It is shown
 * at the booth and changes no status.
 *
 * Adapted from eparking backend/src/jobs/reconciliation.service.ts.
 * DISABLE_JOBS=1 turns the queue off (tests, scripts); the methods still work
 * when called directly.
 *
 * Redis must run with maxmemory-policy noeviction (docs/05-known-issues.md L3).
 */

export const VERIFY_FALLBACK_MS = 20_000;
export { LATE_CHECK_MINUTES };
const SWEEP_EVERY_MS = 2 * 60_000;
const QUEUE = 'qrpark-payments';

/**
 * Every job this app enqueues (delayed verifies, sweep runs) is removed once it
 * completes; at most 50 failed jobs are kept for a look. Redis runs with
 * maxmemory and noeviction (Sprint 6a, L3), so nothing may pile up in it: a
 * full Redis would refuse the payment locks (fail closed, 503).
 */
export const JOB_RETENTION = { removeOnComplete: true, removeOnFail: 50 } as const;

@Injectable()
export class ReconciliationService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ReconciliationService.name);
  private queue: Queue | null = null;
  private worker: Worker | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly site: SiteService,
    private readonly settlement: SettlementService,
    private readonly gateways: GatewayRegistry,
  ) {}

  /** PASS-2b: moved to jobs/redis-connection.ts, unchanged (the "mail" queue uses it too). */
  private connection(): ConnectionOptions {
    return redisConnection();
  }

  async onModuleInit() {
    if (process.env.DISABLE_JOBS === '1') {
      this.logger.log('Background jobs disabled (DISABLE_JOBS=1)');
      return;
    }
    const connection = this.connection();
    this.queue = new Queue(QUEUE, { connection });
    this.worker = new Worker(
      QUEUE,
      async (job) => {
        if (job.name === 'verify') return this.verifyOne(job.data.reference as string);
        if (job.name === 'sweep') return this.sweep();
        if (job.name === 'delivery') return this.checkDelivery(job.data.reference as string);
        return undefined;
      },
      { connection },
    );
    this.worker.on('failed', (job, error) => this.logger.error(`Job ${job?.name} failed: ${error.message}`));
    await this.scheduleSweep();
    this.logger.log('Payment reconciliation worker started');
  }

  /** The repeating payment sweep (one scheduler; each run removed when done). */
  async scheduleSweep(): Promise<void> {
    await this.queue?.upsertJobScheduler('payment-sweep', { every: SWEEP_EVERY_MS }, { name: 'sweep', opts: { ...JOB_RETENTION } });
  }

  async onModuleDestroy() {
    await this.worker?.close().catch(() => undefined);
    await this.queue?.close().catch(() => undefined);
  }

  /**
   * Schedule a verify. NEVER throws: by now the payment exists and may be in
   * the customer's hands; the sweep still picks it up if scheduling fails.
   */
  async scheduleVerify(reference: string, delayMs: number = VERIFY_FALLBACK_MS): Promise<void> {
    if (!this.queue) return;
    try {
      await this.queue.add(
        'verify',
        { reference },
        { delay: delayMs, ...JOB_RETENTION, jobId: `verify-${delayMs}-${reference}` },
      );
    } catch (error) {
      this.logger.error(`Could not schedule a verify for ${reference}: ${(error as Error).message}. The sweep will pick it up.`);
    }
  }

  /** TERM-1: ask twice, seconds after a push, whether the terminal received it. NEVER throws (as scheduleVerify). */
  async scheduleDelivery(reference: string): Promise<void> {
    if (!this.queue) return;
    try {
      for (const delay of TERMINAL_DELIVERY_DELAYS_MS) {
        await this.queue.add('delivery', { reference }, { delay, ...JOB_RETENTION, jobId: `delivery-${delay}-${reference}` });
      }
    } catch (error) {
      this.logger.error(`Could not schedule a delivery check for ${reference}: ${(error as Error).message}`);
    }
  }

  /** TERM-1: records that the terminal received the last push. No answer, or "no": nothing. Never a status. */
  async checkDelivery(reference: string): Promise<void> {
    const payment = await this.prisma.payment.findFirst({
      where: { siteId: await this.site.getId(), reference, provider: 'PAYSTACK_TERMINAL', status: 'PENDING', terminalDeliveredAt: null, terminalEventId: { not: null } },
    });
    if (!payment?.terminalId || !payment.terminalEventId || !this.gateways.forPayment(payment).isConfigured()) return;
    if ((await this.gateways.terminal().delivered(payment.terminalId, payment.terminalEventId)) !== true) return;
    await this.prisma.$executeRaw`
      UPDATE payment SET terminal_delivered_at = now()
       WHERE id = ${payment.id}::uuid AND status = 'PENDING' AND terminal_event_id = ${payment.terminalEventId}`;
  }

  /**
   * PAY-2: a verify as soon as possible, for one of our payments that a
   * public route (Monnify's return page or webhook) has just mentioned. Queued
   * at once under the same job id as any other immediate verify of it, so a
   * queued one is never doubled; with the queue off (tests, scripts) it runs
   * the same verifyOne directly. The caller has already de-duplicated it.
   */
  async verifySoon(reference: string): Promise<void> {
    if (this.queue) return this.scheduleVerify(reference, 0);
    try {
      await this.verifyOne(reference);
    } catch (error) {
      this.logger.error(`Could not verify ${reference}: ${(error as Error).name}`);
    }
  }

  /**
   * One delayed check. PENDING: as before. A CARD payment that ended
   * ABANDONED or FAILED within LATE_CHECK_MINUTES (for example cancelled at
   * the booth before this check fired): asked again (T8).
   */
  async verifyOne(reference: string): Promise<void> {
    // PASS-2: ticket payments and pass payments (PASS-2c: either gateway), with the same protections.
    const payment = await this.prisma.payment.findFirst({ where: { reference, ...GATEWAY_PAYMENTS }, select: { status: true } });
    if (!payment) return;
    if (payment.status === 'PENDING') return this.settlement.verifyAndApply(reference);
    if (payment.status === 'ABANDONED' || payment.status === 'FAILED') return this.settlement.verifyEnded(reference);
  }

  /** Every PENDING payment older than the fallback, oldest first, one at a time. */
  async sweep(): Promise<void> {
    const siteId = await this.site.getId();
    const stale = await this.prisma.payment.findMany({
      // PASS-2: ticket payments and pass payments (PASS-2c: either gateway).
      where: { siteId, status: 'PENDING', ...GATEWAY_PAYMENTS, createdAt: { lt: new Date(Date.now() - VERIFY_FALLBACK_MS) } },
      orderBy: { createdAt: 'asc' },
      select: { reference: true },
      take: 200,
    });
    // At most one Paystack call per payment per sweep: a payment this sweep
    // abandons in the PENDING pass is not asked again in the ended pass.
    const asked = new Set<string>();
    for (const { reference } of stale) {
      asked.add(reference);
      try {
        await this.settlement.verifyAndApply(reference);
      } catch (error) {
        this.logger.error(`Sweep could not check ${reference}: ${(error as Error).message}`);
      }
    }

    // T8: CARD (TRANSFER-1: and ONLINE) payments that ended ABANDONED or FAILED within LATE_CHECK_MINUTES
    // (verifyEnded re-checks the time on the database clock). PAY-2: a Monnify
    // one also until MONNIFY_LATE_UNTIL_MINUTES after it was created (its
    // checkout lives 40 minutes).
    // PASS-2c: an ended Paystack pass payment is re-checked until PAYSTACK_PASS_LATE_HOURS after it was
    // created (its transfer account may live that long), once in each PAYSTACK_PASS_RECHECK_MINUTES of its
    // age: the sweep runs every 2 minutes, so the first 2 minutes of each block pick it up.
    // TERM-1: an ended card terminal payment that was PUSHED is re-checked for TERMINAL_LATE_HOURS after it
    // ended (how long the terminal's request stays payable is not documented): every sweep for
    // LATE_CHECK_MINUTES, then once in each TERMINAL_RECHECK_MINUTES since it ended.
    const ended = await this.prisma.$queryRaw<Array<{ reference: string }>>`
      SELECT reference FROM payment
       WHERE site_id = ${siteId}::uuid AND (method::text IN ('CARD', 'ONLINE') OR terminal_pushed_at IS NOT NULL) AND status IN ('ABANDONED', 'FAILED')
         AND (ticket_id IS NOT NULL OR (pass_period_id IS NOT NULL AND provider IS NOT NULL))
         AND (updated_at >= now() - make_interval(mins => ${LATE_CHECK_MINUTES}::int)
              OR (provider = 'MONNIFY' AND created_at >= now() - make_interval(mins => ${MONNIFY_LATE_UNTIL_MINUTES}::int))
              OR (provider = 'PAYSTACK' AND pass_period_id IS NOT NULL
                  AND created_at >= now() - make_interval(hours => ${PAYSTACK_PASS_LATE_HOURS}::int)
                  AND mod(floor(extract(epoch FROM now() - created_at) / 60)::int, ${PAYSTACK_PASS_RECHECK_MINUTES}::int) < 2)
              OR (terminal_pushed_at IS NOT NULL
                  AND updated_at >= now() - make_interval(hours => ${TERMINAL_LATE_HOURS}::int)
                  AND mod(floor(extract(epoch FROM now() - updated_at) / 60)::int, ${TERMINAL_RECHECK_MINUTES}::int) < 2))
       ORDER BY updated_at ASC
       LIMIT 200`;
    for (const { reference } of ended) {
      if (asked.has(reference)) continue;
      asked.add(reference);
      try {
        await this.settlement.verifyEnded(reference);
      } catch (error) {
        this.logger.error(`Sweep could not re-check ${reference}: ${(error as Error).message}`);
      }
    }
  }
}
