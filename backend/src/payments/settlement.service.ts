import { Injectable, Logger } from '@nestjs/common';
import type { Payment, PaymentProvider, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { SiteService } from '../site.service';
import { GatewayRegistry } from '../gateways/payment-gateway';
import { amountMatches, paystackPaidAt, windowExpired } from '../paystack/verdicts';
import { ATTENTION_TEXT, monnifyAttention, monnifyConfirmedMethod, monnifyPaid, monnifyStorable } from '../monnify/verdicts';
import { LATE_CHECK_MINUTES, MONNIFY_LATE_UNTIL_MINUTES, PASS_ONLINE_WINDOW_MINUTES, PAYSTACK_PASS_LATE_HOURS, TERMINAL_LATE_HOURS } from '../jobs/verify-schedule';
import { paystackPassAttention, paystackPassMethod, paystackPassPaid } from '../paystack/pass-verdicts';
import { terminalAttention, terminalKind, terminalPaid, terminalStorable } from '../paystack/terminal-verdicts';
import { AuditService } from '../audit/audit.service';
import { ReceiptMailService } from '../mail/receipt-mail.service';
import { markPassPeriodPaid } from '../passes/pass-paid';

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
 *
 * TERM-1: a card terminal payment (provider PAYSTACK_TERMINAL) settles ONLY
 * from its own verify answer (paystack/terminal-verdicts.ts), and the database
 * refuses anything else (0016, payment_terminal_guard). The terminal's screen,
 * its receipt and an operator's word are never proof. An answer we do not
 * recognise changes nothing.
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

/** The gateway's answer, judged: settle with this method, or stop with this result. */
type Verdict = { ok: true; method: 'CARD' | 'TRANSFER' | 'TERMINAL' } | { ok: false; result: SettleResult };

/**
 * PASS-2: the payments the gateway paths (verify, late check, sweep,
 * attention) handle: every ticket payment, and a pass payment made through a
 * gateway (PASS-2c: Monnify or Paystack, the one PAYMENT_PROVIDER named when
 * its checkout opened). A pass CASH payment has no provider and is never
 * among them.
 */
export const GATEWAY_PAYMENTS = { OR: [{ ticketId: { not: null } }, { passPeriodId: { not: null }, provider: { not: null } }] };

/** PASS-2c: the attention list takes Monnify payments, and Paystack PASS payments (the database says the same: 0013); TERM-1: and terminal payments (0016). */
const ATTENTION_PAYMENTS = { OR: [{ provider: 'MONNIFY' as const }, { provider: 'PAYSTACK_TERMINAL' as const }, { provider: 'PAYSTACK' as const, passPeriodId: { not: null } }] };

/** The attention text in the log, naming the payment's own gateway. */
function attentionText(reason: keyof typeof ATTENTION_TEXT, provider: PaymentProvider | null): string {
  const text = ATTENTION_TEXT[reason];
  if (provider === 'PAYSTACK_TERMINAL') return text.replace(/Monnify/g, gatewayName(provider));
  return provider === 'PAYSTACK' ? text.replace(/Monnify/g, 'Paystack').replace(/the ticket fee/g, 'the amount due') : text;
}

/** The gateway as a person looks it up. TERM-1: the terminals are E-Parking Solution's, another Paystack business. */
const gatewayName = (provider: PaymentProvider | null) =>
  provider === 'MONNIFY' ? 'Monnify' : provider === 'PAYSTACK_TERMINAL' ? 'E-Parking Solution Paystack' : 'Paystack';

/**
 * PASS-2c: the mark the settlement adds to Paystack's stored answer when a PASS payment is confirmed
 * from Paystack's verify answer. The database (0013, payment_pass_online_guard) takes a Paystack pass
 * payment to SUCCESS or DUPLICATE only with it, so code that settles from a webhook body (the release
 * before PASS-2c, after a code-only rollback) cannot settle one.
 */
export const PASS_VERIFY_MARK = 'qrpark_confirmed_by';

/** TERM-1: a terminal answer as stored; only a CONFIRMING one carries the mark the database asks for (0016). */
function terminalAnswer(data: Record<string, unknown>, confirmed: boolean): Prisma.InputJsonValue {
  return { ...terminalStorable(data), ...(confirmed ? { [PASS_VERIFY_MARK]: 'verify' } : {}) } as Prisma.InputJsonValue;
}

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
    private readonly audit: AuditService,
    private readonly receipts: ReceiptMailService,
  ) {}

  /** The gateway's answer as stored on the payment: each provider into its own columns. */
  private answerColumns(provider: PaymentProvider, data: Record<string, unknown>) {
    // TERM-1: reached only after judge() accepted a verify answer.
    if (provider === 'PAYSTACK_TERMINAL') return { gatewayEvent: terminalAnswer(data, true) };
    return provider === 'MONNIFY'
      ? { gatewayEvent: monnifyStorable(data) as Prisma.InputJsonValue }
      : { paystackPaidAt: paystackPaidAt(data), paystackEvent: storable(data) };
  }

  /** A pass payment's stored answer: as answerColumns, and Paystack's marked as confirmed by its verify answer (0013). */
  private passAnswerColumns(provider: PaymentProvider, data: Record<string, unknown>, source: 'webhook' | 'verify') {
    if (provider !== 'PAYSTACK') return this.answerColumns(provider, data);
    const kept = storable(data) as Record<string, unknown>;
    delete kept[PASS_VERIFY_MARK];
    if (source === 'verify') kept[PASS_VERIFY_MARK] = 'verify';
    return { paystackPaidAt: paystackPaidAt(data), paystackEvent: kept as Prisma.InputJsonValue };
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
    // PASS-2b: the receipt row is made in the transaction; its job is queued after the commit.
    let receipt: { paymentId: string; emailId: string } | null = null;
    const result = await this.prisma.$transaction(
      async (tx) => {
        const found = await tx.payment.findFirst({ where: { siteId, reference }, select: { id: true, ticketId: true } });
        // PASS-2: a pass payment (a link's) settles through the same judgement, on its pass period.
        if (found && found.ticketId === null) {
          const settled = await this.settlePass(tx, siteId, found.id, reference, data, source, provider);
          if (settled.result === 'settled') {
            const emailId = await this.receipts.prepare(tx, siteId, settled.passId!, found.id);
            if (emailId) receipt = { paymentId: found.id, emailId };
          }
          return settled.result;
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
        const verdict = await this.judge(tx, payment, reference, data, source, provider, 'the ticket');
        if (!verdict.ok) return verdict.result;
        const method = verdict.method;

        if (ticket.payment_status === 'PAID') {
          await tx.payment.update({
            where: { id: payment.id },
            data: { status: 'DUPLICATE', method, ...this.answerColumns(provider, data) },
          });
          // Names the payment's own gateway: a Monnify duplicate is refunded in Monnify's dashboard.
          const gateway = gatewayName(payment.provider);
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
            `LATE_SUCCESS for ${reference} via ${source}: ${gatewayName(provider)} confirmed a payment marked ${status}. Ticket PAID.`,
          );
        }
        this.logger.log(`Payment ${reference} SUCCESS (${method}) via ${source}; ticket ${ticket.ticket_number} PAID`);
        return 'settled';
      },
      { timeout: 20_000 },
    );
    const queued = receipt as { paymentId: string; emailId: string } | null;
    if (queued) await this.receipts.enqueue(queued.paymentId, queued.emailId);
    return result;
  }

  /**
   * The gateway's answer for one payment, judged the SAME way for a ticket
   * and for a pass period (PASS-2): its own gateway only; Monnify only from
   * its verify answer; never a payment on the attention list; Monnify PAID
   * only with our reference, the exact amount and NGN (Paystack: the exact
   * amount); the method from Monnify's own answer, and only one we offered.
   * Anything else is put on the attention list where it applies and is never
   * settled. [subject] only names what stays unpaid in the log line.
   */
  private async judge(
    tx: Prisma.TransactionClient,
    payment: Payment,
    reference: string,
    data: Record<string, unknown>,
    source: 'webhook' | 'verify',
    provider: PaymentProvider,
    subject: 'the ticket' | 'the pass period',
  ): Promise<Verdict> {
    if (payment.method === 'CASH') return { ok: false, result: 'already' };
    // PAY-2: only the payment's own gateway may settle it.
    if (payment.provider !== provider) {
      this.logger.error(`WRONG_PROVIDER for ${reference} via ${source}: an answer from ${provider} for a ${payment.provider} payment. Ignored.`);
      return { ok: false, result: 'wrong-provider' };
    }
    // PASS-2c: a PASS payment settles only from its gateway's verify answer, whatever the gateway.
    const isPass = payment.passPeriodId !== null;
    // TERM-1: nor does a terminal payment settle from anything but its verify answer.
    const isTerminal = provider === 'PAYSTACK_TERMINAL';
    if ((provider === 'MONNIFY' || isPass || isTerminal) && source !== 'verify') {
      this.logger.error(
        `WRONG_SOURCE for ${reference}: a ${isPass ? 'pass' : isTerminal ? 'terminal' : 'Monnify'} payment settles only from its verify answer. Ignored.`,
      );
      return { ok: false, result: 'wrong-source' };
    }
    if (payment.attentionReason !== null) {
      this.logger.error(
        `ATTENTION for ${reference} via ${source}: the payment is on the attention list (${payment.attentionReason}). ` +
          `Not settled; ${subject} is not paid. Handle it off-system.`,
      );
      return { ok: false, result: 'attention' };
    }
    // PASS-2c: a Paystack PASS payment has its own rule (pass-verdicts.ts); a Paystack ticket keeps amountMatches.
    // TERM-1: a terminal payment has its own too (terminal-verdicts.ts).
    const confirmed = isTerminal
      ? terminalPaid(payment, data)
      : provider === 'MONNIFY' ? monnifyPaid(payment, data) : isPass ? paystackPassPaid(payment, data) : amountMatches(payment, data);
    if (!confirmed) {
      const flagged = isTerminal ? terminalAttention(payment, data) : provider === 'MONNIFY' ? monnifyAttention(payment, data) : isPass ? paystackPassAttention(payment, data) : null;
      if (flagged) await this.writeAttention(tx, payment, flagged);
    }
    if (!confirmed) {
      this.logger.error(
        `AMOUNT_MISMATCH for ${reference} via ${source}: ${provider}'s amount, currency, status or reference is not ` +
          `${payment.amountKobo} kobo NGN PAID. Not settled; ${subject} is not paid.`,
      );
      return { ok: false, result: 'amount-mismatch' };
    }
    // TERM-1: whatever the customer used on the terminal (card, transfer, USSD) is "Paid on terminal" (owner, O2).
    if (isTerminal) return { ok: true, method: 'TERMINAL' };
    // TRANSFER-1: the method from Monnify's own answer; one we did not offer is never PAID.
    let method: 'CARD' | 'TRANSFER' = 'CARD';
    if (provider === 'MONNIFY') {
      const fromAnswer = monnifyConfirmedMethod(payment.method, data);
      if (fromAnswer === null) {
        await this.writeAttention(tx, payment, monnifyAttention(payment, data) ?? { reason: 'UNEXPECTED_METHOD', amountPaidKobo: null });
        return { ok: false, result: 'unexpected-method' };
      }
      method = fromAnswer;
    } else if (isPass) {
      // PASS-2c: Paystack's own channel in the verify answer; one we did not offer is never PAID.
      const fromAnswer = paystackPassMethod(data);
      if (fromAnswer === null) {
        await this.writeAttention(tx, payment, paystackPassAttention(payment, data) ?? { reason: 'UNEXPECTED_METHOD', amountPaidKobo: null });
        return { ok: false, result: 'unexpected-method' };
      }
      method = fromAnswer;
    }
    return { ok: true, method };
  }

  /**
   * PASS-2: Monnify's verify answer for a pass link's payment. Lock order as
   * every pass write: the PASS row FOR UPDATE, then the payment, then the
   * period. Judged by judge() exactly as a ticket payment is; then:
   *
   *   pass cancelled meanwhile   attention PASS_CANCELLED: recorded, never
   *                              PAID, never lost (refund in Monnify)
   *   period already paid        DUPLICATE, ERROR DOUBLE_PAYMENT (refund in
   *                              the Monnify dashboard); the period paid once
   *   period UNPAID              SUCCESS (method from the answer) and the
   *                              period PAID through it (dates set by the
   *                              database; the QR issued on the first payment;
   *                              the live link marked used), audited
   *
   * Log lines carry the reference and the pass id: never the plate, the
   * holder, a token or the payload.
   */
  private async settlePass(
    tx: Prisma.TransactionClient,
    siteId: string,
    paymentId: string,
    reference: string,
    data: Record<string, unknown>,
    source: 'webhook' | 'verify',
    provider: PaymentProvider,
  ): Promise<{ result: SettleResult; passId?: string }> {
    const target = await tx.payment.findUniqueOrThrow({
      where: { id: paymentId },
      select: { passPeriodId: true, passPeriod: { select: { passId: true, seq: true } } },
    });
    if (!target.passPeriodId || !target.passPeriod) return { result: 'unknown-reference' };
    const passId = target.passPeriod.passId;
    const [pass] = await tx.$queryRaw<Array<{ plate: string; cancelled: boolean }>>`
      SELECT plate, cancelled_at IS NOT NULL AS cancelled FROM pass WHERE id = ${passId}::uuid FOR UPDATE`;
    const [{ status, db_now }] = await tx.$queryRaw<Array<{ status: string; db_now: Date }>>`
      SELECT status::text AS status, now() AS db_now FROM payment WHERE id = ${paymentId}::uuid FOR UPDATE`;
    if (status === 'SUCCESS' || status === 'DUPLICATE') return { result: 'already' };
    const [period] = await tx.$queryRaw<Array<{ status: string }>>`
      SELECT status::text AS status FROM pass_period WHERE id = ${target.passPeriodId}::uuid FOR UPDATE`;

    const payment = await tx.payment.findUniqueOrThrow({ where: { id: paymentId } });
    const verdict = await this.judge(tx, payment, reference, data, source, provider, 'the pass period');
    if (!verdict.ok) return { result: verdict.result };
    const method = verdict.method;

    if (pass.cancelled) {
      await this.writeAttention(tx, payment, { reason: 'PASS_CANCELLED', amountPaidKobo: payment.amountKobo });
      return { result: 'attention' };
    }
    if (period.status !== 'UNPAID') {
      await tx.payment.update({ where: { id: paymentId }, data: { status: 'DUPLICATE', method, ...this.passAnswerColumns(provider, data, source) } });
      this.logger.error(
        `DOUBLE_PAYMENT for ${reference} via ${source}: ${gatewayName(provider)} confirmed a payment for pass ${passId} period ` +
          `${target.passPeriod.seq}, which was already paid. Recorded as DUPLICATE; refund it in the ${gatewayName(provider)} dashboard.`,
      );
      return { result: 'duplicate' };
    }
    await tx.payment.update({
      where: { id: paymentId },
      data: { status: 'SUCCESS', method, paidAt: db_now, ...this.passAnswerColumns(provider, data, source) },
    });
    const paid = await markPassPeriodPaid(tx, siteId, passId, target.passPeriodId, paymentId);
    await this.audit.record({
      client: tx,
      // The admin who sent the link (or opened it at the desk): the payment's operator. The gateway confirmed it.
      actorId: payment.operatorId,
      action: 'PASS_ONLINE_PAID',
      targetType: 'payment',
      targetId: paymentId,
      detail: {
        plate: pass.plate,
        periodSeq: target.passPeriod.seq,
        amountKobo: payment.amountKobo,
        method,
        reference,
        startDate: paid.startDate,
        endDate: paid.endDate,
        confirmedBy: `${gatewayName(provider)} verify`,
      },
    });
    if (status !== 'PENDING') {
      this.logger.warn(`LATE_SUCCESS for ${reference} via ${source}: ${gatewayName(provider)} confirmed a pass payment marked ${status}. Period PAID.`);
    }
    this.logger.log(`Pass payment ${reference} SUCCESS (${method}) via ${source}; pass ${passId} period PAID`);
    return { result: 'settled', passId };
  }

  /**
   * TRANSFER-1 (condition 1): write the attention mark, and NOTHING else: the
   * status, amount, paid time and method stay as they are (payment_guard
   * refuses otherwise). Never on a SUCCESS or DUPLICATE payment (that money is
   * already ours), never once handled; the same mark twice writes nothing.
   */
  private async writeAttention(
    db: Prisma.TransactionClient | PrismaService,
    payment: Pick<Payment, 'id' | 'reference' | 'attentionReason' | 'attentionAmountPaidKobo' | 'provider'>,
    flag: AttentionWrite,
  ): Promise<boolean> {
    if (payment.attentionReason === flag.reason && payment.attentionAmountPaidKobo === flag.amountPaidKobo) return false;
    const { count } = await db.payment.updateMany({
      where: {
        id: payment.id,
        ...ATTENTION_PAYMENTS,
        status: { notIn: ['SUCCESS', 'DUPLICATE'] },
        attentionResolvedAt: null,
      },
      data: { attentionReason: flag.reason, attentionAt: new Date(), attentionAmountPaidKobo: flag.amountPaidKobo },
    });
    if (count === 1) {
      this.logger.error(`ATTENTION_${flag.reason} for ${payment.reference}: ${attentionText(flag.reason, payment.provider)}`);
    }
    return count === 1;
  }

  /**
   * TRANSFER-1: any verify answer for a Monnify payment that reports money not
   * ours to accept goes to the attention list. Called before acting on the
   * answer; changes nothing else.
   */
  async noteAttention(reference: string, provider: PaymentProvider, data: Record<string, unknown> | null): Promise<void> {
    if (!data) return;
    const siteId = await this.site.getId();
    // PASS-2c: Paystack answers are flagged only for a PASS payment (a ticket's are logged, as before).
    const where = provider === 'MONNIFY' || provider === 'PAYSTACK_TERMINAL' ? { siteId, reference, provider, ...GATEWAY_PAYMENTS } : { siteId, reference, provider, passPeriodId: { not: null } };
    const payment = await this.prisma.payment.findFirst({ where });
    if (!payment || payment.status === 'SUCCESS' || payment.status === 'DUPLICATE') return;
    const flag =
      provider === 'PAYSTACK_TERMINAL' ? terminalAttention(payment, data) : provider === 'MONNIFY' ? monnifyAttention(payment, data) : paystackPassAttention(payment, data);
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
    const payment = await this.prisma.payment.findFirst({ where: { siteId, reference, provider: 'MONNIFY', ...GATEWAY_PAYMENTS } });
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
    const stored = provider === 'PAYSTACK_TERMINAL' ? { gatewayEvent: terminalAnswer(data, false) } : provider === 'MONNIFY' ? { gatewayEvent: monnifyStorable(data) as Prisma.InputJsonValue } : { paystackEvent: storable(data) };
    const { count } = await this.prisma.payment.updateMany({
      where: { siteId, reference, status: 'PENDING', provider, ...GATEWAY_PAYMENTS },
      data: { status: 'FAILED', ...stored },
    });
    if (count === 1) this.logger.log(`Payment ${reference} FAILED (${provider})`);
    return count === 1;
  }

  /** The payment's own gateway, or null (logged ERROR) when its keys are not configured: then nothing changes. */
  private gatewayOf(payment: Payment) {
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
    // PASS-2: ticket payments and pass link payments (Monnify).
    const payment = await this.prisma.payment.findFirst({ where: { siteId, reference, ...GATEWAY_PAYMENTS } });
    if (!payment || payment.status !== 'PENDING') return;

    if (payment.provider === 'PAYSTACK_TERMINAL') return this.verifyTerminal(siteId, payment);

    const gateway = this.gatewayOf(payment);
    if (!gateway) return;
    const answer = await gateway.verify(payment);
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

    // PASS-2: nobody waits at a booth for a pass payment: it is abandoned only once
    // PASS_ONLINE_WINDOW_MINUTES (45) are over, whatever its gateway (PASS-2c).
    const minutes = payment.passPeriodId ? PASS_ONLINE_WINDOW_MINUTES : await this.windowMinutes(siteId, payment.provider);
    if (windowExpired(payment.createdAt, new Date(), minutes)) {
      await this.abandon(payment.id, reference, `not paid within ${minutes} minutes`);
    }
  }

  /**
   * TERM-1: a PENDING card terminal payment, asked with its own request code.
   *
   *   never pushed            nobody was asked to pay: ABANDONED at the window,
   *                           without asking anyone; before it, nothing
   *   paid, exactly           settle (SUCCESS, ticket PAID)
   *   paid, not exactly       attention list; ABANDONED at the window, so the
   *                           ticket, the operator and the terminal are free
   *   failed                  FAILED (still re-checked, verifyEnded)
   *   pending                 ABANDONED once past the window (still re-checked)
   *   anything else, 404 or   NOTHING, whatever the window says: a bad key or
   *   no answer               an archived request never ends a payment
   *
   * The answer itself is judged here (terminalKind); the gateway's own summary
   * of it is not used.
   */
  private async verifyTerminal(siteId: string, payment: Payment): Promise<void> {
    const { id, reference } = payment;
    const minutes = await this.windowMinutes(siteId, payment.provider);
    const over = windowExpired(payment.createdAt, new Date(), minutes);
    if (payment.terminalPushedAt === null) {
      if (over) await this.abandonUnpushed(id, reference);
      return;
    }
    const gateway = this.gatewayOf(payment);
    if (!gateway) return;
    const answer = await gateway.verify(payment);
    const data = answer.data;
    const kind = data ? terminalKind(payment, data) : 'unknown';
    await this.noteAttention(reference, gateway.provider, data);
    if (data && kind === 'success') {
      const result = await this.settleSuccess(reference, data, 'verify', gateway.provider);
      if (result !== 'attention' && result !== 'amount-mismatch') return;
    } else if (data && kind === 'failed') {
      await this.markFailed(reference, data, gateway.provider);
      return;
    } else if (kind !== 'pending') {
      this.logger.error(`TERMINAL_UNKNOWN for ${reference}: Paystack's answer was not understood or did not come. Nothing changed; asked again later.`);
      return;
    }
    if (over) await this.abandon(id, reference, `not paid on the terminal within ${minutes} minutes`);
  }

  /** Only while still never pushed: a push recorded meanwhile wins. */
  private async abandonUnpushed(paymentId: string, reference: string): Promise<void> {
    const { count } = await this.prisma.payment.updateMany({
      where: { id: paymentId, status: 'PENDING', terminalPushedAt: null },
      data: { status: 'ABANDONED' },
    });
    if (count === 1) this.logger.log(`Payment ${reference} ABANDONED: never sent to the terminal`);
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
    const [found] = await this.prisma.$queryRaw<Array<{ recent: boolean; id: string }>>`
      SELECT (updated_at >= now() - make_interval(mins => ${LATE_CHECK_MINUTES}::int)
              OR (provider = 'MONNIFY' AND created_at >= now() - make_interval(mins => ${MONNIFY_LATE_UNTIL_MINUTES}::int))
              -- PASS-2c: a Paystack pass payment's transfer account may live up to 8 hours.
              OR (provider = 'PAYSTACK' AND pass_period_id IS NOT NULL
                  AND created_at >= now() - make_interval(hours => ${PAYSTACK_PASS_LATE_HOURS}::int))
              -- TERM-1: how long a pushed request stays payable is not documented.
              OR (terminal_pushed_at IS NOT NULL
                  AND updated_at >= now() - make_interval(hours => ${TERMINAL_LATE_HOURS}::int))) AS recent,
             id::text AS id
        FROM payment
       WHERE site_id = ${siteId}::uuid AND reference = ${reference}
         AND (method::text IN ('CARD', 'ONLINE') OR terminal_pushed_at IS NOT NULL) AND status IN ('ABANDONED', 'FAILED')
         AND (ticket_id IS NOT NULL OR (pass_period_id IS NOT NULL AND provider IS NOT NULL))`;
    if (!found || !found.recent) return;

    const payment = await this.prisma.payment.findUniqueOrThrow({ where: { id: found.id } });
    const gateway = this.gatewayOf(payment);
    if (!gateway) return;
    const answer = await gateway.verify(payment);
    await this.noteAttention(reference, gateway.provider, answer.data);
    // TERM-1: a terminal answer is judged here, as in verifyTerminal.
    const paid = payment.provider === 'PAYSTACK_TERMINAL' ? !!answer.data && terminalKind(payment, answer.data) === 'success' : answer.kind === 'success';
    if (paid && answer.data) {
      await this.settleSuccess(reference, answer.data, 'verify', gateway.provider);
    }
  }

  /**
   * TERM-1: before a NEW card payment of a ticket, its earlier card terminal
   * requests that ended are asked about once more: the customer may have paid
   * one after we stopped waiting. Paid: the ticket is PAID and the caller
   * refuses. No answer changes nothing and blocks nothing (the 24-hour
   * re-check goes on). The latest five, together.
   */
  async recheckEarlierTerminal(ticketId: string): Promise<void> {
    const earlier = await this.prisma.payment.findMany({
      where: { ticketId, provider: 'PAYSTACK_TERMINAL', status: { in: ['ABANDONED', 'FAILED'] }, terminalPushedAt: { not: null } },
      orderBy: { createdAt: 'desc' },
      take: 5,
      select: { reference: true },
    });
    await Promise.all(earlier.map(({ reference }) => this.verifyEnded(reference)));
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
