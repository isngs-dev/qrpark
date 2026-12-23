import { createHash } from 'node:crypto';
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { PaymentProvider } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { SiteService } from '../site.service';
import { AuditService } from '../audit/audit.service';
import { LockService } from '../lock/lock.service';
import { RedisService } from '../redis.service';
import { GatewayRegistry } from '../gateways/payment-gateway';
import { SettlementService } from '../payments/settlement.service';
import { ReconciliationService } from '../jobs/reconciliation.service';
import { PASS_ONLINE_WINDOW_MINUTES } from '../jobs/verify-schedule';
import { lagosClock } from './pass-rules';
import { PassesService } from './passes.service';
import { PassPayService } from './pass-pay.service';
import { deskPayAvailability, gatewayLabel, linkTokenHash, newLinkToken } from './pass-links';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_STOP_NOTE = 200;
const LOCK_TTL_MS = 30_000;
/** One desk key opens one link: a repeat within this long is refused, never a second token. */
const DESK_KEY_TTL_MS = 24 * 60 * 60_000;
/** "Check payment now": at most one verify per payment in this long. */
export const CHECK_NOW_EVERY_MS = 10_000;

/**
 * PASS-2c: pay at the desk. Written new. ADMIN only (the controller says so).
 *
 * payNow   makes a payment link for the period WITHOUT emailing it (via DESK),
 *          then opens the gateway checkout at once, through the same code as
 *          the /pay page's Pay button (PassPayService). The token is returned
 *          in this answer ONLY, for the admin's browser to draw the QR of
 *          PASS_PAY_URL#token and to forget; it is never logged, audited,
 *          stored (only its hash) or put in Redis. One idempotency key per
 *          drawing of the page: a repeat is refused (409), never a second link.
 *          The period's lock (the same as the pay page's) serialises it with
 *          every checkout of the period.
 * check    asks for one verify now (throttled); changes nothing itself.
 * stop     asks the payment's OWN gateway first: paid -> settled (PAID); no
 *          answer -> refused, nothing changes; unpaid -> ABANDONED and the
 *          period's live link revoked CHECKOUT_STOPPED; cash is then allowed,
 *          and a new checkout no longer waits for the stopped one. The late
 *          checks still run: money that arrives later is a DUPLICATE, refunded
 *          in the gateway's dashboard.
 * Every action is audited with the admin, the device and the database time.
 */
@Injectable()
export class PassDeskService {
  private readonly logger = new Logger(PassDeskService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly site: SiteService,
    private readonly audit: AuditService,
    private readonly lock: LockService,
    private readonly redis: RedisService,
    private readonly gateways: GatewayRegistry,
    private readonly settlement: SettlementService,
    private readonly jobs: ReconciliationService,
    private readonly payPage: PassPayService,
    private readonly passes: PassesService,
  ) {}

  private payUrl(): string | null {
    return process.env.PASS_PAY_URL?.trim() || null;
  }

  private ids(passId: string, periodId: string) {
    if (!UUID.test(passId)) throw new NotFoundException('Unknown pass');
    if (!UUID.test(periodId)) throw new NotFoundException('Unknown period');
  }

  private async locked<T>(periodId: string, work: () => Promise<T>): Promise<T> {
    return this.lock.withLock(`pass-checkout:${periodId}`, LOCK_TTL_MS, work, 'open this payment');
  }

  // ------------------------------------------------------------------ pay now

  async payNow(passId: string, periodId: string, actorId: string, device: string, idempotencyKey: string) {
    this.ids(passId, periodId);
    const siteId = await this.site.getId();
    const gateway = this.gateways.current();
    const payUrl = this.payUrl();
    const pre = deskPayAvailability({ provider: gateway.provider, configured: gateway.isConfigured(), refusal: this.gateways.onlineRefusal() }, payUrl, Number.MAX_SAFE_INTEGER);
    if (!pre.available) throw new ConflictException(pre.reason);

    return this.locked(periodId, async () => {
      // One key, one link. Fail closed: without Redis, nothing is opened.
      let first: string | null;
      try {
        first = await this.redis
          .connection()
          .set(`pass-desk:key:${createHash('sha256').update(idempotencyKey).digest('hex')}`, '1', 'PX', DESK_KEY_TTL_MS, 'NX');
      } catch {
        throw new ServiceUnavailableException('Redis is not available: nothing was opened. Try again in a moment.');
      }
      if (first !== 'OK') {
        throw new ConflictException('Already opened from this page. Reload the pass page: the QR cannot be shown again; stop the checkout there, then pay now again.');
      }
      if (await this.payPage.newCheckoutBlocked(periodId)) throw new ConflictException(await this.blockedText(periodId));

      const token = newLinkToken();
      const made = await this.prisma.$transaction(
        async (tx) => {
          const [pass] = await tx.$queryRaw<Array<{ plate: string; cancelled: boolean }>>`
            SELECT plate, cancelled_at IS NOT NULL AS cancelled
              FROM pass WHERE id = ${passId}::uuid AND site_id = ${siteId}::uuid FOR UPDATE`;
          if (!pass) throw new NotFoundException('Unknown pass');
          if (pass.cancelled) throw new ConflictException('This pass is cancelled');
          const period = await tx.passPeriod.findFirst({ where: { id: periodId, passId }, select: { seq: true, status: true, amountKobo: true } });
          if (!period) throw new NotFoundException('Unknown period');
          if (period.status !== 'UNPAID') throw new ConflictException('This period is already paid');
          const fits = deskPayAvailability({ provider: gateway.provider, configured: true }, payUrl, period.amountKobo);
          if (!fits.available) throw new ConflictException(fits.reason);
          const pending = await tx.payment.findFirst({ where: { passPeriodId: periodId, status: 'PENDING' }, select: { id: true } });
          if (pending) throw new ConflictException('An online payment for this period is in progress: wait until it ends, or stop it');

          // One live link per period: an emailed one is replaced (the button says so).
          const replaced = await tx.$queryRaw<Array<{ id: string }>>`
            UPDATE pass_pay_link SET revoked_at = now(), revoked_by = ${actorId}::uuid, revoked_reason = 'REPLACED'
             WHERE pass_period_id = ${periodId}::uuid AND revoked_at IS NULL AND used_at IS NULL
            RETURNING id::text AS id`;
          const link = await tx.passPayLink.create({
            data: { siteId, passPeriodId: periodId, tokenHash: linkTokenHash(token), createdById: actorId, via: 'DESK' },
            select: { id: true, expiresAt: true },
          });
          await this.audit.record({
            client: tx,
            actorId,
            action: 'PASS_DESK_PAY_OPENED',
            targetType: 'pass_pay_link',
            targetId: link.id,
            detail: {
              plate: pass.plate,
              periodSeq: period.seq,
              amountKobo: period.amountKobo,
              provider: gateway.provider,
              expiresAt: link.expiresAt.toISOString(),
              replaced: replaced.length > 0,
              device,
            },
          });
          return { linkId: link.id, plate: pass.plate, seq: period.seq, amountKobo: period.amountKobo, expiresAt: link.expiresAt };
        },
        { timeout: 15_000 },
      );

      const opened = await this.payPage.checkoutForLinkLocked(made.linkId);
      if (opened.state !== 'CHECKOUT' && opened.state !== 'WAIT') {
        // The gateway refused to start it: nobody can pay through this link, so it stops now (the amount unfreezes).
        await this.prisma.$transaction(async (tx) => {
          const stopped = await tx.$executeRaw`
            UPDATE pass_pay_link SET revoked_at = now(), revoked_by = ${actorId}::uuid, revoked_reason = 'CHECKOUT_STOPPED'
             WHERE id = ${made.linkId}::uuid AND revoked_at IS NULL AND used_at IS NULL`;
          if (stopped === 1) {
            await this.audit.record({
              client: tx,
              actorId,
              action: 'PASS_LINK_REVOKED',
              targetType: 'pass_pay_link',
              targetId: made.linkId,
              detail: { plate: made.plate, periodSeq: made.seq, reason: 'CHECKOUT_NOT_STARTED' },
            });
          }
        });
        return {
          state: opened.state,
          message: `${gatewayLabel(gateway.provider)} did not start the checkout: nothing can be paid online now. Take cash, or try again later.`,
          pass: await this.passes.get(passId),
        };
      }
      this.logger.log(`Pass ${passId}: desk payment opened by ${actorId} (${gateway.provider}, ${opened.state})`);
      return {
        state: opened.state,
        // The ONLY place the token leaves the backend. The portal draws PASS_PAY_URL#token and forgets it.
        token,
        payUrl,
        checkoutUrl: opened.checkoutUrl ?? null,
        provider: gateway.provider,
        amountKobo: made.amountKobo,
        expiresAt: made.expiresAt,
        message:
          opened.state === 'CHECKOUT'
            ? `Show the QR to the holder, or open the checkout on this device. The period is PAID only when ${gatewayLabel(gateway.provider)} confirms it.`
            : `${gatewayLabel(gateway.provider)} did not answer the start yet: it is being checked. The QR works once it is confirmed started.`,
        pass: await this.passes.get(passId),
      };
    });
  }

  /** Why a new checkout must wait, with the time it can be tried again (Lagos). */
  private async blockedText(periodId: string): Promise<string> {
    const [row] = await this.prisma.$queryRaw<Array<{ pending: boolean; until: Date | null }>>`
      SELECT bool_or(status = 'PENDING') AS pending,
             max(created_at) + make_interval(mins => ${PASS_ONLINE_WINDOW_MINUTES}::int) AS until
        FROM payment WHERE pass_period_id = ${periodId}::uuid AND status IN ('PENDING', 'ABANDONED', 'FAILED')`;
    if (row?.pending) return 'An online payment for this period is in progress: wait until it ends, or stop it';
    return (
      'An earlier online payment for this period ended less than 45 minutes ago and may still be confirmed by its gateway. ' +
      `Try again after ${row?.until ? lagosClock(row.until) : 'a while'}, or take cash.`
    );
  }

  /** The period's PENDING online payment, with what the pass page and the audit need. */
  private async pending(siteId: string, passId: string, periodId: string) {
    const [row] = await this.prisma.$queryRaw<
      Array<{ id: string; reference: string; provider: PaymentProvider; plate: string; seq: number }>
    >`
      SELECT p.id::text AS id, p.reference, p.provider, pa.plate, pp.seq
        FROM payment p JOIN pass_period pp ON pp.id = p.pass_period_id JOIN pass pa ON pa.id = pp.pass_id
       WHERE p.pass_period_id = ${periodId}::uuid AND pp.pass_id = ${passId}::uuid AND pa.site_id = ${siteId}::uuid
         AND p.status = 'PENDING' AND p.provider IS NOT NULL`;
    return row ?? null;
  }

  // -------------------------------------------------------- check payment now

  async checkNow(passId: string, periodId: string, actorId: string, device: string) {
    this.ids(passId, periodId);
    const siteId = await this.site.getId();
    const payment = await this.pending(siteId, passId, periodId);
    if (!payment) throw new ConflictException('No online payment is in progress for this period');
    let first: string | null;
    try {
      first = await this.redis.connection().set(`pass-desk:check:${payment.reference}`, '1', 'PX', CHECK_NOW_EVERY_MS, 'NX');
    } catch {
      throw new ServiceUnavailableException('Redis is not available: try again in a moment.');
    }
    if (first !== 'OK') return { queued: false, message: 'Checked a moment ago: wait a few seconds.', pass: await this.passes.get(passId) };
    await this.audit.record({
      actorId,
      action: 'PASS_PAYMENT_CHECK_ASKED',
      targetType: 'payment',
      targetId: payment.id,
      detail: { plate: payment.plate, periodSeq: payment.seq, reference: payment.reference, device },
    });
    // A verify like any other: only the gateway's answer changes anything.
    await this.jobs.verifySoon(payment.reference);
    return { queued: true, message: `Asked ${gatewayLabel(payment.provider)} now.`, pass: await this.passes.get(passId) };
  }

  // ------------------------------------------------------ stop this checkout

  async stop(passId: string, periodId: string, actorId: string, device: string, noteInput?: unknown) {
    this.ids(passId, periodId);
    const note = typeof noteInput === 'string' ? noteInput.trim() : '';
    if (note.length > MAX_STOP_NOTE) throw new BadRequestException(`The note is at most ${MAX_STOP_NOTE} characters`);
    const siteId = await this.site.getId();

    return this.locked(periodId, async () => {
      const payment = await this.pending(siteId, passId, periodId);
      if (!payment) throw new ConflictException('No online payment is in progress for this period');
      const label = gatewayLabel(payment.provider);
      const row = await this.prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
      const gateway = this.gateways.forPayment(row);
      if (!gateway.isConfigured()) {
        throw new ConflictException(`The ${label} keys are not set on this server, so ${label} cannot be asked: nothing changed.`);
      }
      // Ask the payment's own gateway first.
      const answer = await gateway.verify(row);
      await this.settlement.noteAttention(payment.reference, gateway.provider, answer.data);
      if (answer.kind === 'unknown') {
        throw new ConflictException(`${label} did not answer, so nothing changed. Try again.`);
      }
      if (answer.kind === 'success' && answer.data) {
        const result = await this.settlement.settleSuccess(payment.reference, answer.data, 'verify', gateway.provider);
        if (result === 'settled' || result === 'already' || result === 'duplicate') {
          return { result: 'PAID' as const, message: `${label} says it was paid: the period is PAID. Take no cash.`, pass: await this.passes.get(passId) };
        }
        throw new ConflictException(`${label} reports money for this payment that cannot be accepted (see Attention). Nothing was stopped.`);
      }

      await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM pass WHERE id = ${passId}::uuid FOR UPDATE`;
        const { count } = await tx.payment.updateMany({ where: { id: payment.id, status: 'PENDING' }, data: { status: 'ABANDONED' } });
        if (count !== 1) throw new ConflictException('The payment changed meanwhile: reload the page');
        await tx.$executeRaw`
          UPDATE pass_pay_link SET revoked_at = now(), revoked_by = ${actorId}::uuid, revoked_reason = 'CHECKOUT_STOPPED'
           WHERE pass_period_id = ${periodId}::uuid AND revoked_at IS NULL AND used_at IS NULL`;
        await this.audit.record({
          client: tx,
          actorId,
          action: 'PASS_DESK_PAY_STOPPED',
          targetType: 'payment',
          targetId: payment.id,
          detail: {
            plate: payment.plate,
            periodSeq: payment.seq,
            reference: payment.reference,
            provider: payment.provider,
            gatewayAnswer: answer.kind,
            device,
            ...(note ? { note } : {}),
          },
        });
      });
      this.logger.warn(`Pass ${passId}: online payment ${payment.reference} stopped by ${actorId} (${payment.provider} said ${answer.kind})`);
      return {
        result: 'STOPPED' as const,
        message:
          `Stopped. Cash can be taken now. If the holder had already paid, that money may still arrive: ` +
          `it will then be recorded as a duplicate and must be refunded in the ${label} dashboard.`,
        pass: await this.passes.get(passId),
      };
    });
  }
}
