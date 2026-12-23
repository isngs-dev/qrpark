import { ConflictException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { SiteService } from '../site.service';
import { LockService } from '../lock/lock.service';
import { GatewayRegistry } from '../gateways/payment-gateway';
import { SettlementService } from '../payments/settlement.service';
import { ReconciliationService } from '../jobs/reconciliation.service';
import { PASS_ONLINE_WINDOW_MINUTES, verifyDelays } from '../jobs/verify-schedule';
import { PAYSTACK_PASS_CHANNELS } from '../paystack/pass-verdicts';
import { payerEmail } from '../payments/payer-email';
import { newPaymentReference } from '../tickets/ticket-codes';
import { isUniqueViolation } from '../tickets/ticket-issuer';
import { CHECKOUT_REUSE_MINUTES, LINK_TOKEN, firstNameOf, gatewayLabel, gatewayMinKobo, linkTokenHash, maskPlate, surnameInitialOf } from './pass-links';

/**
 * PASS-2: the public side of the pass payment link (no login). Written new.
 *
 * Every answer is 200 with a state; the page shows fixed text for each:
 *   INVALID      unknown, revoked or malformed token, or a cancelled pass:
 *                the SAME answer, byte for byte
 *   EXPIRED      a real link past its 24 hours (only a holder of the token sees it)
 *   PAID         the period is paid (the link was used)
 *   LIVE         view only: the details below
 *   CHECKOUT     checkout only: Monnify's checkout address
 *   WAIT         checkout only: an earlier payment is still being confirmed
 *   UNAVAILABLE  checkout only: Monnify or Redis cannot be used now
 *
 * view() is READ-ONLY for the payment: it never opens a checkout and never
 * writes a payment. It writes one thing, the link's open hint (open_count,
 * first_opened_at), which mail scanners may also trigger. Only checkout()
 * (the Pay button) opens a checkout. PASS-2c: with the gateway PAYMENT_PROVIDER
 * names (Paystack or Monnify): card and bank transfer in ONE checkout, the
 * anonymous address, the period's own amount; the payment remembers its
 * gateway and is confirmed only by that gateway's verify answer.
 *
 * No double charge: the Redis lock per period (fail closed), then one PENDING
 * payment per period (database). A second open while a checkout may still be
 * paid gets the SAME checkout; a new checkout is made only once every earlier
 * payment of the period ended (ABANDONED or FAILED) and is past Monnify's
 * late-check window (45 minutes after it was created).
 */

export type PayState = 'INVALID' | 'EXPIRED' | 'PAID' | 'LIVE' | 'CHECKOUT' | 'WAIT' | 'UNAVAILABLE';

type Found = {
  link_id: string;
  link_created_by: string;
  revoked: boolean;
  used: boolean;
  expired: boolean;
  period_id: string;
  period_status: string;
  months: number;
  amount_kobo: number;
  pass_id: string;
  cancelled: boolean;
  holder_name: string;
  plate_norm: string;
  vehicle: string;
  customer: string;
};

const LOCK_TTL_MS = 30_000;

@Injectable()
export class PassPayService {
  private readonly logger = new Logger(PassPayService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly site: SiteService,
    private readonly lock: LockService,
    private readonly gateways: GatewayRegistry,
    private readonly settlement: SettlementService,
    private readonly jobs: ReconciliationService,
  ) {}

  /** The link behind a token, or null. Always one hash and one lookup, whatever the input. */
  private async find(token: unknown): Promise<Found | null> {
    const siteId = await this.site.getId();
    const text = typeof token === 'string' ? token : '';
    const row = await this.lookup(siteId, linkTokenHash(text), null);
    if (!row || !LINK_TOKEN.test(text)) return null;
    return row;
  }

  /** One link with its period and pass, by its token's hash or (PASS-2c, the desk) by its id. */
  private async lookup(siteId: string, hash: string | null, linkId: string | null): Promise<Found | null> {
    const [row] = await this.prisma.$queryRaw<Found[]>`
      SELECT l.id::text AS link_id, l.created_by::text AS link_created_by,
             l.revoked_at IS NOT NULL AS revoked, l.used_at IS NOT NULL AS used, (now() >= l.expires_at) AS expired,
             pp.id::text AS period_id, pp.status::text AS period_status, pp.months, pp.amount_kobo,
             pa.id::text AS pass_id, pa.cancelled_at IS NOT NULL AS cancelled, pa.holder_name, pa.plate_norm,
             vc.name AS vehicle, cc.name AS customer
        FROM pass_pay_link l
        JOIN pass_period pp ON pp.id = l.pass_period_id
        JOIN pass pa ON pa.id = pp.pass_id
        JOIN vehicle_category vc ON vc.id = pa.vehicle_category_id
        JOIN customer_category cc ON cc.id = pa.customer_category_id
       WHERE l.site_id = ${siteId}::uuid
         AND (l.token_hash = ${hash} OR l.id = ${linkId}::uuid)`;
    return row ?? null;
  }

  /** The state every answer starts from. */
  private stateOf(found: Found | null): 'INVALID' | 'EXPIRED' | 'PAID' | 'LIVE' {
    if (!found || found.cancelled) return 'INVALID';
    if (found.used || found.period_status !== 'UNPAID') return 'PAID';
    if (found.revoked) return 'INVALID';
    if (found.expired) return 'EXPIRED';
    return 'LIVE';
  }

  /** What the pay page shows. Never the phone, email, full name, full plate, pass id, QR or any reference. */
  async view(token: unknown) {
    const found = await this.find(token);
    const state = this.stateOf(found);
    if (state !== 'LIVE' || !found) return { state };
    await this.prisma.$executeRaw`
      UPDATE pass_pay_link SET open_count = open_count + 1, first_opened_at = COALESCE(first_opened_at, now())
       WHERE id = ${found.link_id}::uuid AND revoked_at IS NULL AND used_at IS NULL`;
    const setting = await this.prisma.siteSetting.findUnique({
      where: { siteId: await this.site.getId() },
      select: { displayName: true, receiptOrgName: true },
    });
    return {
      state,
      brandLine: setting?.receiptOrgName || setting?.displayName || '',
      firstName: firstNameOf(found.holder_name),
      surnameInitial: surnameInitialOf(found.holder_name),
      plateMasked: maskPlate(found.plate_norm),
      vehicleType: found.vehicle,
      customerCategory: found.customer,
      months: found.months,
      amountKobo: found.amount_kobo,
    };
  }

  /** The Pay button. */
  async checkout(token: unknown): Promise<{ state: PayState; checkoutUrl?: string }> {
    const found = await this.find(token);
    const state = this.stateOf(found);
    if (state !== 'LIVE' || !found) return { state };
    if (!this.gateways.current().isConfigured() || this.gateways.onlineRefusal()) return { state: 'UNAVAILABLE' };
    try {
      return await this.lock.withLock(`pass-checkout:${found.period_id}`, LOCK_TTL_MS, () => this.checkoutLocked(found), 'open this payment');
    } catch (error) {
      if (error instanceof ConflictException) return { state: 'WAIT' };
      if (error instanceof ServiceUnavailableException) return { state: 'UNAVAILABLE' };
      throw error;
    }
  }

  /**
   * PASS-2c: the desk's checkout for the link it has just made. The caller
   * (PassDeskService) holds the period's lock already.
   */
  async checkoutForLinkLocked(linkId: string): Promise<{ state: PayState; checkoutUrl?: string }> {
    const found = await this.lookup(await this.site.getId(), null, linkId);
    const state = this.stateOf(found);
    if (state !== 'LIVE' || !found) return { state };
    if (!this.gateways.current().isConfigured() || this.gateways.onlineRefusal()) return { state: 'UNAVAILABLE' };
    return this.checkoutLocked(found);
  }

  private async checkoutLocked(found: Found): Promise<{ state: PayState; checkoutUrl?: string }> {
    const siteId = await this.site.getId();
    // An open payment of this period: the same checkout while it may still be paid.
    const [open] = await this.prisma.$queryRaw<Array<{ reference: string; url: string | null; reusable: boolean }>>`
      SELECT reference, authorization_url AS url,
             created_at >= now() - make_interval(mins => ${CHECKOUT_REUSE_MINUTES}::int) AS reusable
        FROM payment WHERE pass_period_id = ${found.period_id}::uuid AND status = 'PENDING'`;
    if (open) {
      if (open.reusable) return open.url ? { state: 'CHECKOUT', checkoutUrl: open.url } : { state: 'WAIT' };
      // Past the checkout's 40 minutes: ask its gateway before anything new (it settles, or abandons after 45).
      await this.settlement.verifyAndApply(open.reference);
      const again = this.stateOf(await this.reread(found));
      if (again !== 'LIVE') return { state: again };
    }
    // A new checkout only once every earlier payment ended and is past the late-check window,
    // or (PASS-2c) was stopped by an admin after its gateway said it was unpaid.
    if (await this.newCheckoutBlocked(found.period_id)) return { state: 'WAIT' };
    const gateway = this.gateways.current();
    if (found.amount_kobo < gatewayMinKobo(gateway.provider)) return { state: 'UNAVAILABLE' };

    let payment: { id: string; reference: string; amountKobo: number };
    try {
      payment = await this.prisma.$transaction(
        async (tx) => {
          const [pass] = await tx.$queryRaw<Array<{ cancelled: boolean }>>`
            SELECT cancelled_at IS NOT NULL AS cancelled FROM pass WHERE id = ${found.pass_id}::uuid FOR UPDATE`;
          const [link] = await tx.$queryRaw<Array<{ live: boolean }>>`
            SELECT (revoked_at IS NULL AND used_at IS NULL AND now() < expires_at) AS live
              FROM pass_pay_link WHERE id = ${found.link_id}::uuid FOR UPDATE`;
          const period = await tx.passPeriod.findUniqueOrThrow({ where: { id: found.period_id }, select: { status: true, amountKobo: true } });
          if (pass.cancelled || !link.live || period.status !== 'UNPAID') throw new ConflictException('changed');
          const n = await tx.payment.count({ where: { passPayLinkId: found.link_id } });
          return tx.payment.create({
            data: {
              siteId,
              passPeriodId: found.period_id,
              passPayLinkId: found.link_id,
              // The period's own amount (the key (pass_period_id, amount_kobo) makes it equal).
              amountKobo: period.amountKobo,
              method: 'ONLINE',
              // PASS-2c: the gateway the server names now; the payment keeps it for ever.
              provider: gateway.provider,
              status: 'PENDING',
              reference: newPaymentReference(),
              idempotencyKey: `link:${found.link_id}:${n + 1}`,
              // The admin who sent the link (the database requires an ADMIN on a pass payment).
              operatorId: found.link_created_by,
              gateId: null,
              deviceRef: 'pass-link',
            },
            select: { id: true, reference: true, amountKobo: true },
          });
        },
        { timeout: 15_000 },
      );
    } catch (error) {
      if (error instanceof ConflictException) {
        const now = this.stateOf(await this.reread(found));
        return { state: now === 'LIVE' ? 'WAIT' : now };
      }
      if (isUniqueViolation(error)) return { state: 'WAIT' };
      throw error;
    }

    // The row exists before the holder can pay, so a webhook that arrives first still finds it.
    const result = await gateway.initialize({
      reference: payment.reference,
      amountKobo: payment.amountKobo,
      // Never the holder's address: the anonymous one (payer-email.ts).
      email: payerEmail(null),
      description: 'Parking pass',
      // Paystack: card and bank transfer only (Monnify's checkout offers its own card + transfer).
      ...(gateway.provider === 'PAYSTACK' ? { channels: PAYSTACK_PASS_CHANNELS } : {}),
    });
    if (result.outcome === 'refused') {
      await this.settlement.abandon(payment.id, payment.reference, `${gatewayLabel(gateway.provider)} refused to start it`);
      return { state: 'UNAVAILABLE' };
    }
    if (result.outcome === 'unknown') {
      // The gateway MAY have it: it stays PENDING (no second checkout) and is checked.
      for (const delay of verifyDelays('unknown', PASS_ONLINE_WINDOW_MINUTES)) await this.jobs.scheduleVerify(payment.reference, delay);
      return { state: 'WAIT' };
    }
    await this.prisma.payment.update({
      where: { id: payment.id },
      data: { authorizationUrl: result.checkoutUrl, gatewayReference: result.gatewayReference },
    });
    for (const delay of verifyDelays('accepted', PASS_ONLINE_WINDOW_MINUTES)) await this.jobs.scheduleVerify(payment.reference, delay);
    this.logger.log(`Pass checkout ${payment.reference} started (${gateway.provider}) from a link (pass ${found.pass_id})`);
    return { state: 'CHECKOUT', checkoutUrl: result.checkoutUrl! };
  }

  /**
   * True while an earlier payment of the period may still be paid: one is
   * PENDING, or one ended (ABANDONED or FAILED) less than
   * PASS_ONLINE_WINDOW_MINUTES after it was created - unless an admin stopped
   * it (its link revoked CHECKOUT_STOPPED, after its gateway said unpaid).
   */
  async newCheckoutBlocked(periodId: string): Promise<boolean> {
    const [{ blocked }] = await this.prisma.$queryRaw<Array<{ blocked: bigint }>>`
      SELECT count(*) AS blocked FROM payment p
       WHERE p.pass_period_id = ${periodId}::uuid
         AND (p.status = 'PENDING' OR (p.status IN ('ABANDONED', 'FAILED')
              AND p.created_at >= now() - make_interval(mins => ${PASS_ONLINE_WINDOW_MINUTES}::int)
              AND NOT EXISTS (SELECT 1 FROM pass_pay_link l
                               WHERE l.id = p.pass_pay_link_id AND l.revoked_reason::text = 'CHECKOUT_STOPPED')))`;
    return Number(blocked) > 0;
  }

  private async reread(found: Found): Promise<Found | null> {
    const [row] = await this.prisma.$queryRaw<Array<Pick<Found, 'revoked' | 'used' | 'expired' | 'period_status' | 'cancelled'>>>`
      SELECT l.revoked_at IS NOT NULL AS revoked, l.used_at IS NOT NULL AS used, (now() >= l.expires_at) AS expired,
             pp.status::text AS period_status, pa.cancelled_at IS NOT NULL AS cancelled
        FROM pass_pay_link l JOIN pass_period pp ON pp.id = l.pass_period_id JOIN pass pa ON pa.id = pp.pass_id
       WHERE l.id = ${found.link_id}::uuid`;
    return row ? { ...found, ...row } : null;
  }
}
