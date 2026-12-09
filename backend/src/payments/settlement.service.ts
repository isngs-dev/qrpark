import { Injectable, Logger } from '@nestjs/common';
import type { Payment, PaymentProvider, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { SiteService } from '../site.service';
import { GatewayRegistry } from '../gateways/payment-gateway';
import { amountMatches, paystackPaidAt, windowExpired } from '../paystack/verdicts';
import { ATTENTION_TEXT, monnifyAttention, monnifyConfirmedMethod, monnifyPaid, monnifyStorable } from '../monnify/verdicts';
import { LATE_CHECK_MINUTES, MONNIFY_LATE_UNTIL_MINUTES } from '../jobs/verify-schedule';

/**
 * Everything that moves a CARD payment out of PENDING, and the only place a
 * card payment marks its ticket PAID. Every move is Paystack's answer, from a
 * signed webhook or a verify call; the payment window only decides what an
 * unpaid answer means.
 *
 * Adapted from eparking backend/src/paystack/paystack.service.ts: no
 * UNRESOLVED status (an unknown outcome stays PENDING here); since Sprint R
 * the ticket already exists and SUCCESS marks it PAID in the same
 * transaction.
 *
 * Log lines carry the reference and a reason only: never the payload, card
 * data, the checkout link, the access code or a token.
 *
 * PAY-2: every answer comes from the payment's OWN gateway (payment.provider,
 * through GatewayRegistry.forPayment), never from the current setting. An
 * answer from one gateway never settles a payment of the other; a gateway
 * whose keys are missing leaves its payments PENDING, never PAID.
 */

export type SettleResult =
  | 'settled'
  | 'duplicate'
  | 'already'
  | 'unknown-reference'
  | 'amount-mismatch'
  | 'wrong-provider'
  // TRANSFER-1: Monnify's PAID came by a method we did not offer (attention).
  | 'unexpected-method'
  // TRANSFER-1: the payment is on the attention list: it is never settled.
  | 'attention'
  // TRANSFER-1: a Monnify payment settles only from its VERIFY answer.
  | 'wrong-source';

type AttentionWrite = { reason: NonNullable<Payment['attentionReason']>; amountPaidKobo: number | null };

/** What is kept of Paystack's payload. The reusable card authorization code is dropped. */
function storable(payload: Record<string, unknown>): Prisma.InputJsonValue {
  const copy = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>;
  const auth = copy.authorization as Record<string, unknown> | undefined;
  if (auth && typeof auth === 'object') delete auth.authorization_code;
  return copy as Prisma.InputJsonValue;
}

@Injectable()
export class SettlementService {
  private readonly logger = new Logger(SettlementService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly site: SiteService,
    private readonly gateways: GatewayRegistry,
  ) {}

  /** The gateway's answer as stored on the payment: each provider into its own columns. */
  private answerColumns(provider: PaymentProvider, data: Record<string, unknown>) {
    return provider === 'MONNIFY'
      ? { gatewayEvent: monnifyStorable(data) as Prisma.InputJsonValue }
      : { paystackPaidAt: paystackPaidAt(data), paystackEvent: storable(data) };
  }

  /**
   * Paystack says the charge succeeded. Idempotent, keyed on our reference.
   *
   * Lock order, the same as the booth: the TICKET row FOR UPDATE first, then
   * the payment row. Cash and this path for one ticket therefore serialise;
   * two deliveries at the same moment too (the second sees SUCCESS or
   * DUPLICATE and does nothing).
   *
   *   ticket UNPAID            payment SUCCESS, ticket PAID through it
   *   ticket already PAID      payment DUPLICATE (Q1): Paystack's time and
   *                            payload kept, no paid_at, the ticket untouched,
   *                            ERROR DOUBLE_PAYMENT (refund in that
   *                            payment's own gateway, named in the line)
   *   ticket expired           SUCCESS and PAID all the same (Q2): it stays
   *                            EXPIRED at exit; WARN LATE_SUCCESS_EXPIRED
   *   payment was ABANDONED    accepted (Paystack is the authority);
   *   or FAILED                WARN LATE_SUCCESS
   *
   * TRANSFER-1, Monnify: only from the VERIFY answer (never a webhook body).
   * The method is set here, once: ONLINE becomes CARD or TRANSFER from
   * Monnify's own paymentMethod, in the same update as SUCCESS or DUPLICATE
   * (payment_guard). A method we did not offer, or a payment already on the
   * attention list, is never settled.
   */
  async settleSuccess(
    reference: string,
    data: Record<string, unknown>,
    source: 'webhook' | 'verify',
    provider: PaymentProvider = 'PAYSTACK',
  ): Promise<SettleResult> {
    const siteId = await this.site.getId();
    return this.prisma.$transaction(
      async (tx) => {
        const found = await tx.payment.findFirst({ where: { siteId, reference }, select: { id: true, ticketId: true } });
        // PASS-1: a pass payment is settled by PassesService (PASS-2 wires its gateway answers); never here.
        if (found && found.ticketId === null) {
          this.logger.warn(`PASS_PAYMENT_IGNORED: ${reference} is a pass payment; ticket settlement does not touch it`);
          return 'unknown-reference';
        }
        if (!found) {
          this.logger.warn(`Paystack SUCCESS for unknown reference ${reference} via ${source}; ignored`);
          return 'unknown-reference';
        }
        const [ticket] = await tx.$queryRaw<Array<{ payment_status: string; ticket_number: string; expired: boolean; db_now: Date }>>`
          SELECT payment_status::text AS payment_status, ticket_number, (now() >= valid_until) AS expired, now() AS db_now
            FROM ticket WHERE id = ${found.ticketId!}::uuid FOR UPDATE`;
        const [{ status }] = await tx.$queryRaw<Array<{ status: string }>>`
          SELECT status::text AS status FROM payment WHERE id = ${found.id}::uuid FOR UPDATE`;
        if (status === 'SUCCESS' || status === 'DUPLICATE') return 'already';

        const payment = await tx.payment.findUniqueOrThrow({ where: { id: found.id } });
        if (payment.method === 'CASH') return 'already';
        // PAY-2: only the payment's own gateway may settle it.
        if (payment.provider !== provider) {
          this.logger.error(`WRONG_PROVIDER for ${reference} via ${source}: an answer from ${provider} for a ${payment.provider} payment. Ignored.`);
          return 'wrong-provider';
        }
        if (provider === 'MONNIFY' && source !== 'verify') {
          this.logger.error(`WRONG_SOURCE for ${reference}: a Monnify payment settles only from its verify answer. Ignored.`);
          return 'wrong-source';
        }
        if (payment.attentionReason !== null) {
          this.logger.error(
            `ATTENTION for ${reference} via ${source}: the payment is on the attention list (${payment.attentionReason}). ` +
              'Not settled; the ticket is not paid. Handle it off-system.',
          );
          return 'attention';
        }
        const confirmed = provider === 'MONNIFY' ? monnifyPaid(payment, data) : amountMatches(payment, data);
        if (provider === 'MONNIFY' && !confirmed) {
          const flagged = monnifyAttention(payment, data);
          if (flagged) await this.writeAttention(tx, payment, flagged);
        }
        if (!confirmed) {
          this.logger.error(
            `AMOUNT_MISMATCH for ${reference} via ${source}: ${provider}'s amount, currency, status or reference is not ` +
              `${payment.amountKobo} kobo NGN PAID. Not settled; the ticket is not paid.`,
          );
          return 'amount-mismatch';
        }
        // TRANSFER-1: the method from Monnify's own answer; one we did not offer is never PAID.
        let method: 'CARD' | 'TRANSFER' = 'CARD';
        if (provider === 'MONNIFY') {
          const fromAnswer = monnifyConfirmedMethod(payment.method, data);
          if (fromAnswer === null) {
            await this.writeAttention(tx, payment, monnifyAttention(payment, data) ?? { reason: 'UNEXPECTED_METHOD', amountPaidKobo: null });
            return 'unexpected-method';
          }
          method = fromAnswer;
        }

        if (ticket.payment_status === 'PAID') {
          await tx.payment.update({
            where: { id: payment.id },
            data: { status: 'DUPLICATE', method, ...this.answerColumns(provider, data) },
          });
          // Names the payment's own gateway: a Monnify duplicate is refunded in Monnify's dashboard.
          const gateway = payment.provider === 'MONNIFY' ? 'Monnify' : 'Paystack';
          this.logger.error(
            `DOUBLE_PAYMENT for ${reference} via ${source}: ${gateway} confirmed a payment for ticket ` +
              `${ticket.ticket_number}, which was already paid. Recorded as DUPLICATE; refund it in the ${gateway} dashboard.`,
          );
          return 'duplicate';
        }

        await tx.payment.update({
          where: { id: payment.id },
          data: { status: 'SUCCESS', method, paidAt: ticket.db_now, ...this.answerColumns(provider, data) },
        });
        await tx.ticket.update({
          where: { id: found.ticketId! },
          data: { paymentStatus: 'PAID', paidPaymentId: payment.id, paidAt: ticket.db_now },
        });
        if (ticket.expired) {
          this.logger.warn(
            `LATE_SUCCESS_EXPIRED for ${reference} via ${source}: ticket ${ticket.ticket_number} had expired. ` +
              'Recorded and marked PAID; it stays EXPIRED and cannot exit. Nothing is refunded in the app.',
          );
        } else if (status !== 'PENDING') {
          this.logger.warn(
            `LATE_SUCCESS for ${reference} via ${source}: Paystack confirmed a payment marked ${status}. Ticket PAID.`,
          );
        }
        this.logger.log(`Payment ${reference} SUCCESS (${method}) via ${source}; ticket ${ticket.ticket_number} PAID`);
        return 'settled';
      },
      { timeout: 20_000 },
    );
  }

  /**
   * TRANSFER-1 (condition 1): write the attention mark, and NOTHING else: the
   * status, amount, paid time and method stay as they are (payment_guard
   * refuses otherwise). Never on a SUCCESS or DUPLICATE payment (that money is
   * already ours), never once handled; the same mark twice writes nothing.
   */
  private async writeAttention(
    db: Prisma.TransactionClient | PrismaService,
    payment: Pick<Payment, 'id' | 'reference' | 'attentionReason' | 'attentionAmountPaidKobo'>,
    flag: AttentionWrite,
  ): Promise<boolean> {
    if (payment.attentionReason === flag.reason && payment.attentionAmountPaidKobo === flag.amountPaidKobo) return false;
    const { count } = await db.payment.updateMany({
      where: {
        id: payment.id,
        provider: 'MONNIFY',
        status: { notIn: ['SUCCESS', 'DUPLICATE'] },
        attentionResolvedAt: null,
      },
      data: { attentionReason: flag.reason, attentionAt: new Date(), attentionAmountPaidKobo: flag.amountPaidKobo },
    });
    if (count === 1) {
      this.logger.error(`ATTENTION_${flag.reason} for ${payment.reference}: ${ATTENTION_TEXT[flag.reason]}`);
    }
    return count === 1;
  }

  /**
   * TRANSFER-1: any verify answer for a Monnify payment that reports money not
   * ours to accept goes to the attention list. Called before acting on the
   * answer; changes nothing else.
   */
  async noteAttention(reference: string, provider: PaymentProvider, data: Record<string, unknown> | null): Promise<void> {
    if (provider !== 'MONNIFY' || !data) return;
    const siteId = await this.site.getId();
    const payment = await this.prisma.payment.findFirst({ where: { siteId, reference, provider: 'MONNIFY', ticketId: { not: null } } });
    if (!payment || payment.status === 'SUCCESS' || payment.status === 'DUPLICATE') return;
    const flag = monnifyAttention(payment, data);
    if (flag) await this.writeAttention(this.prisma, payment, flag);
  }

  /**
   * TRANSFER-1: Monnify's signed REJECTED_PAYMENT notice for one of our
   * payments. It may ONLY create an attention row (REJECTED, with the amount
   * Monnify says was sent): never a status, never an amount, never PAID. On a
   * payment already confirmed it writes nothing and logs an ERROR.
   */
  async noteRejected(reference: string, amountPaidKobo: number | null): Promise<'flagged' | 'confirmed' | 'unknown' | 'unchanged'> {
    const siteId = await this.site.getId();
    const payment = await this.prisma.payment.findFirst({ where: { siteId, reference, provider: 'MONNIFY', ticketId: { not: null } } });
    if (!payment) return 'unknown';
    if (payment.status === 'SUCCESS' || payment.status === 'DUPLICATE') {
      this.logger.error(`MONNIFY_REJECTED for ${reference}, a payment already ${payment.status}: nothing recorded. Check it in the Monnify dashboard.`);
      return 'confirmed';
    }
    return (await this.writeAttention(this.prisma, payment, { reason: 'REJECTED', amountPaidKobo })) ? 'flagged' : 'unchanged';
  }

  /** The payment's gateway says the charge failed. Only a PENDING payment of THAT gateway moves; SUCCESS is final. */
  async markFailed(reference: string, data: Record<string, unknown>, provider: PaymentProvider = 'PAYSTACK'): Promise<boolean> {
    const siteId = await this.site.getId();
    const stored = provider === 'MONNIFY' ? { gatewayEvent: monnifyStorable(data) as Prisma.InputJsonValue } : { paystackEvent: storable(data) };
    const { count } = await this.prisma.payment.updateMany({
      where: { siteId, reference, status: 'PENDING', provider, ticketId: { not: null } },
      data: { status: 'FAILED', ...stored },
    });
    if (count === 1) this.logger.log(`Payment ${reference} FAILED (${provider})`);
    return count === 1;
  }

  /** The payment's own gateway, or null (logged ERROR) when its keys are not configured: then nothing changes. */
  private gatewayOf(payment: { provider: PaymentProvider | null; reference: string }) {
    if (payment.provider === null) return null;
    const gateway = this.gateways.forPayment(payment);
    if (!gateway.isConfigured()) {
      this.logger.error(
        `PROVIDER_NOT_CONFIGURED for ${payment.reference}: it was started with ${payment.provider}, whose keys are not ` +
          'set. It stays as it is until they are; it is never marked paid without its own gateway.',
      );
      return null;
    }
    return gateway;
  }

  /**
   * Ask Paystack how a PENDING payment stands, and act on the answer:
   *
   *   success                 settle (and issue the ticket)
   *   failed                  FAILED
   *   abandoned / pending     ABANDONED once past the window; else stay PENDING
   *   not found               ABANDONED at once if Paystack never gave us a
   *                           checkout; else as abandoned
   *   unknown (no answer)     nothing, whatever the window says
   */
  async verifyAndApply(reference: string): Promise<void> {
    const siteId = await this.site.getId();
    // PASS-1: ticket payments only, until PASS-2 handles pass payments.
    const payment = await this.prisma.payment.findFirst({ where: { siteId, reference, ticketId: { not: null } } });
    if (!payment || payment.status !== 'PENDING') return;

    const gateway = this.gatewayOf(payment);
    if (!gateway) return;
    const answer = await gateway.verify(reference);
    await this.noteAttention(reference, gateway.provider, answer.data);
    if (answer.kind === 'success' && answer.data) {
      await this.settleSuccess(reference, answer.data, 'verify', gateway.provider);
      return;
    }
    if (answer.kind === 'failed') {
      await this.markFailed(reference, answer.data ?? {}, gateway.provider);
      return;
    }
    if (answer.kind === 'unknown') return;

    if (answer.kind === 'not_found' && payment.authorizationUrl === null) {
      await this.abandon(payment.id, reference, `${gateway.provider} has no such transaction`);
      return;
    }

    const minutes = await this.windowMinutes(siteId, payment.provider);
    if (windowExpired(payment.createdAt, new Date(), minutes)) {
      await this.abandon(payment.id, reference, `not paid within ${minutes} minutes`);
    }
  }

  /**
   * T8: a CARD (or, TRANSFER-1, an ONLINE) payment that already ENDED (ABANDONED or FAILED), asked again
   * within LATE_CHECK_MINUTES of ending (its updated_at, on the database
   * clock: every status change writes it, and nothing else touches an ended
   * payment). Only Paystack's SUCCESS changes anything, through the unchanged
   * settleSuccess: LATE_SUCCESS (ticket PAID), or DUPLICATE when the ticket was
   * paid meanwhile (by cash). Any other answer, or none, changes nothing.
   */
  async verifyEnded(reference: string): Promise<void> {
    const siteId = await this.site.getId();
    // PAY-2 (condition B): a Monnify checkout lives 40 minutes, longer than a
    // short window plus LATE_CHECK_MINUTES, so a Monnify payment is also
    // late-checked until MONNIFY_LATE_UNTIL_MINUTES after it was created.
    const [found] = await this.prisma.$queryRaw<Array<{ recent: boolean; provider: PaymentProvider | null }>>`
      SELECT (updated_at >= now() - make_interval(mins => ${LATE_CHECK_MINUTES}::int)
              OR (provider = 'MONNIFY' AND created_at >= now() - make_interval(mins => ${MONNIFY_LATE_UNTIL_MINUTES}::int))) AS recent,
             provider
        FROM payment
       WHERE site_id = ${siteId}::uuid AND reference = ${reference}
         AND method::text IN ('CARD', 'ONLINE') AND status IN ('ABANDONED', 'FAILED') AND ticket_id IS NOT NULL`;
    if (!found || !found.recent) return;

    const gateway = this.gatewayOf({ provider: found.provider, reference });
    if (!gateway) return;
    const answer = await gateway.verify(reference);
    await this.noteAttention(reference, gateway.provider, answer.data);
    if (answer.kind === 'success' && answer.data) {
      await this.settleSuccess(reference, answer.data, 'verify', gateway.provider);
    }
  }

  /**
   * TRANSFER-1: how long a PENDING payment may wait. A Monnify payment (card or
   * transfer, the customer's choice) has the transfer window; Paystack's card
   * keeps the payment window.
   */
  async windowMinutes(siteId: string, provider: PaymentProvider | null): Promise<number> {
    const setting = await this.prisma.siteSetting.findUniqueOrThrow({
      where: { siteId },
      select: { paymentWindowMinutes: true, transferWindowMinutes: true },
    });
    return provider === 'MONNIFY' ? setting.transferWindowMinutes : setting.paymentWindowMinutes;
  }

  /** PENDING -> ABANDONED. A later Paystack SUCCESS can still settle it. */
  async abandon(paymentId: string, reference: string, reason: string): Promise<void> {
    const { count } = await this.prisma.payment.updateMany({
      where: { id: paymentId, status: 'PENDING' },
      data: { status: 'ABANDONED' },
    });
    if (count === 1) this.logger.log(`Payment ${reference} ABANDONED: ${reason}`);
  }
}
