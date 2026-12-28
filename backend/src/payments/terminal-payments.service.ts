import { BadGatewayException, ConflictException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { Payment } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { SiteService } from '../site.service';
import { AuditService } from '../audit/audit.service';
import { LockService } from '../lock/lock.service';
import { GatewayRegistry } from '../gateways/payment-gateway';
import { terminalRequestOf } from '../paystack/terminal-verdicts';
import type { TerminalPresence } from '../paystack/terminal.gateway';
import { ReconciliationService } from '../jobs/reconciliation.service';
import { locationFor } from '../config/gate-in-service';
import { newPaymentReference } from '../tickets/ticket-codes';
import { isUniqueViolation } from '../tickets/ticket-issuer';
import { LOCK_TTL_MS, PaymentsService, RESEND_AFTER_SECONDS, UUID, refuse, subjectOf, type BoothInput, type PaymentView } from './payments.service';
import { SettlementService } from './settlement.service';
import type { Actor } from '../auth/auth.guard';

/**
 * TERM-1: "Card on terminal". Our server makes a Paystack payment request for
 * the ticket's fee and pushes it to the booth's own terminal; the customer
 * pays in Paystack's app there. Written new, in the shape of
 * PaymentsService.startCard, and with its helpers. Cancel is
 * PaymentsService.cancel, shared with Pay online.
 *
 * TERM-2: with via "app" the booth app opens Paystack's app itself with this
 * request's reference, and nothing is pushed; the push (Send again) is the
 * fallback. terminal_pushed_at then means "given out", so the checks, the
 * cancel and the 24-hour re-check treat both the same.
 *
 * NOTHING HERE MAKES A TICKET PAID. Only the settlement does, from Paystack's
 * verify answer (settlement.service.ts).
 *
 * The order that protects the money: the payment row, then the request, then
 * the request SAVED (committed), then the push. A request the terminal can be
 * paid on is always one we can ask about.
 */

/** A payment that ended this recently is still shown to the booth after a restart. */
const JUST_ENDED_MINUTES = 10;
/** TERM-2: Paystack is asked for a returning operator at most once in this long, for each payment. */
const CHECK_EVERY_MS = 5_000;
export const OFFLINE_TEXT = 'The card terminal is offline. Check its power and internet, or take cash or Pay online.';
export const BUSY_TEXT = 'The card terminal is busy. Finish or cancel what is on its screen, then try again.';

@Injectable()
export class TerminalPaymentsService {
  private readonly logger = new Logger(TerminalPaymentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly site: SiteService,
    private readonly audit: AuditService,
    private readonly lock: LockService,
    private readonly gateways: GatewayRegistry,
    private readonly settlement: SettlementService,
    private readonly jobs: ReconciliationService,
    private readonly payments: PaymentsService,
  ) {}

  // --------------------------------------------------------------- options

  /**
   * What this booth can offer now, and this operator's own terminal payment
   * that is open or has just ended: Paystack's app was in front of ours, and
   * Android may have closed ours meanwhile.
   */
  async options(actor: Actor) {
    const siteId = await this.site.getId();
    const gate = await locationFor(this.prisma, actor, siteId, 'BOOTH');
    const offer = await this.offer(siteId, gate);
    const online = this.gateways.current();
    const [last] = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT id::text AS id FROM payment
       WHERE site_id = ${siteId}::uuid AND operator_id = ${actor.id}::uuid AND provider = 'PAYSTACK_TERMINAL' AND ticket_id IS NOT NULL
         AND (status = 'PENDING' OR updated_at >= now() - make_interval(mins => ${JUST_ENDED_MINUTES}::int))
       ORDER BY (status = 'PENDING') DESC, created_at DESC LIMIT 1`;
    const reason = online.isConfigured() ? this.gateways.onlineRefusal() : 'Pay online is not set up on this server.';
    return {
      cash: { offered: true },
      online: { offered: reason === null, reason },
      terminal: { offered: offer.reason === null, reason: offer.reason, mode: this.gateways.terminal().mode(), terminalName: gate.cardTerminalName, canOpen: true },
      current: last ? await this.payments.view(this.prisma, await this.prisma.payment.findUniqueOrThrow({ where: { id: last.id } })) : null,
    };
  }

  /** Offered only when the admin switched it on, the booth has a terminal and the server has the key. */
  private async offer(siteId: string, gate: { cardTerminalId: string | null }) {
    const setting = await this.prisma.siteSetting.findUniqueOrThrow({
      where: { siteId },
      select: { terminalPaymentsEnabled: true, terminalCustomerCode: true },
    });
    const no = (reason: string) => ({ reason, terminalId: null, customerCode: null });
    if (!setting.terminalPaymentsEnabled || !setting.terminalCustomerCode) return no('Card on terminal is switched off.');
    if (!gate.cardTerminalId) return no('This booth has no card terminal. Ask the administrator to set one.');
    if (!this.gateways.terminal().isConfigured()) return no('Card on terminal is not set up on this server.');
    return { reason: null, terminalId: gate.cardTerminalId, customerCode: setting.terminalCustomerCode };
  }

  // ----------------------------------------------------------------- start

  async start(actor: Actor, input: BoothInput & { via?: 'app' }, deviceRef: string): Promise<{ created: boolean; payment: PaymentView }> {
    const siteId = await this.site.getId();
    const terminal = this.gateways.terminal();
    const gate = await locationFor(this.prisma, actor, siteId, 'BOOTH');
    const ticketId = await this.payments.resolveTicket(siteId, input);
    const request = { operatorId: actor.id, subject: subjectOf(ticketId, 'TERMINAL') };
    const replay = await this.payments.replay(this.prisma, siteId, input.idempotencyKey, request);
    if (replay) return { created: false, payment: replay };

    const offer = await this.offer(siteId, gate);
    if (offer.reason !== null) throw new ConflictException(offer.reason);
    const { terminalId, customerCode } = offer;
    const mode = terminal.mode();

    return this.lock.withLock(
      `payment:operator:${actor.id}`,
      LOCK_TTL_MS,
      async () => {
        const raced = await this.payments.replay(this.prisma, siteId, input.idempotencyKey, request);
        if (raced) return { created: false, payment: raced };
        await this.payments.refuseLivePending(siteId, { operatorId: actor.id });
        await this.payments.refuseLivePending(siteId, { ticketId });
        await this.payments.refuseLivePending(siteId, { terminalId });
        await this.settlement.recheckEarlierTerminal(ticketId);
        const [paid] = await this.prisma.$queryRaw<Array<{ paid: boolean }>>`SELECT payment_status = 'PAID' AS paid FROM ticket WHERE id = ${ticketId}::uuid`;
        if (paid?.paid) throw new ConflictException('Ticket is already paid');
        this.mustBeFree(await terminal.presence(terminalId));

        let payment: Payment;
        try {
          payment = await this.prisma.$transaction(
            async (tx) => {
              const ticket = await this.payments.lockTicket(tx, ticketId);
              refuse(ticket);
              await this.payments.refusePendingCardOf(tx, ticketId);
              return tx.payment.create({
                data: {
                  siteId,
                  ticketId,
                  amountKobo: ticket.fee_kobo,
                  method: 'TERMINAL',
                  provider: 'PAYSTACK_TERMINAL',
                  status: 'PENDING',
                  reference: newPaymentReference(),
                  idempotencyKey: input.idempotencyKey,
                  operatorId: actor.id,
                  gateId: gate.id,
                  deviceRef,
                  terminalId,
                  terminalMode: mode,
                },
              });
            },
            { timeout: 15_000 },
          );
        } catch (error) {
          if (!isUniqueViolation(error)) throw error;
          const again = await this.payments.replay(this.prisma, siteId, input.idempotencyKey, request);
          if (again) return { created: false, payment: again };
          const open = await this.prisma.payment.findFirst({
            where: { siteId, status: 'PENDING', OR: [{ ticketId }, { operatorId: actor.id, ticketId: { not: null } }, { terminalId }] },
            select: { id: true },
          });
          throw new ConflictException({
            statusCode: 409,
            message: 'Another payment is open for this ticket, for you or on this card terminal. Finish it first.',
            pendingPaymentId: open?.id ?? null,
          });
        }

        const { reference } = payment;
        const failed = async (why: string, make: () => Error): Promise<never> => {
          await this.settlement.abandon(payment.id, reference, why);
          throw make();
        };
        const made = await terminal.createRequest({ reference, amountKobo: payment.amountKobo, customerCode });
        if (made.outcome === 'refused') {
          return failed('Paystack refused the terminal request', () => this.nothingSent(502, 'Paystack refused this payment.', payment.id));
        }
        if (made.outcome === 'unknown') {
          // It may exist at Paystack, but its reference reached nobody and it was never pushed: nobody can pay it.
          this.logger.error(`TERMINAL_ORPHAN_REQUEST for ${reference}: Paystack did not answer when it was made. Never sent to a terminal.`);
          return failed('no answer to the terminal request', () => this.nothingSent(503, 'Paystack did not answer.', payment.id));
        }
        const saved = terminalRequestOf(made.data, payment.amountKobo, mode);
        if (!saved) {
          this.logger.error(`TERMINAL_REQUEST_MISMATCH for ${reference}: Paystack's answer is not the request we asked for (amount, currency, mode or its codes). Never sent to a terminal.`);
          return failed('the terminal request did not match', () => this.nothingSent(502, 'Paystack answered with a different payment.', payment.id));
        }

        // SAVED BEFORE IT IS SENT (or its reference given to the app), in its own committed update.
        const ready = await this.prisma.$executeRaw`
          UPDATE payment SET gateway_reference = ${saved.code}, terminal_request_id = ${saved.id}, terminal_offline_ref = ${saved.offlineRef},
                 terminal_pushed_at = now(), updated_at = now()
           WHERE id = ${payment.id}::uuid AND status = 'PENDING'`;
        if (ready !== 1) throw new ConflictException('This payment has ended. Nothing was sent to the terminal; start again.');

        const answer = async () => ({ created: true, payment: await this.payments.view(this.prisma, await this.prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })) });
        if (input.via === 'app') {
          await this.payments.scheduleChecks(siteId, reference, 'accepted', 'PAYSTACK_TERMINAL');
          this.logger.log(`Terminal payment ${reference} made at ${gate.code} by ${actor.id}, to be opened by the app; nothing pushed`);
          return answer();
        }

        const pushed = await terminal.push(terminalId, { requestId: saved.id, offlineRef: saved.offlineRef, reference });
        if (pushed.outcome === 'refused') {
          return failed('Paystack refused to send it to the terminal', () => this.nothingSent(502, 'Paystack refused to send this payment to the terminal.', payment.id));
        }
        await this.afterPush(siteId, payment.id, reference, pushed);
        this.logger.log(`Terminal payment ${reference} sent to ${gate.code} by ${actor.id}${pushed.outcome === 'unknown' ? ' (no answer: it may have arrived)' : ''}`);
        return answer();
      },
      'take this payment',
    );
  }

  /** The event to ask about, then the checks: at once when Paystack did not answer the push. */
  private async afterPush(siteId: string, id: string, reference: string, pushed: { outcome: string; data: Record<string, unknown> | null }) {
    const event = pushed.data?.id;
    const eventId = (typeof event === 'string' || typeof event === 'number') && /^[A-Za-z0-9_-]{1,100}$/.test(String(event)) ? String(event) : null;
    if (eventId) await this.prisma.payment.update({ where: { id }, data: { terminalEventId: eventId } });
    await this.payments.scheduleChecks(siteId, reference, pushed.outcome === 'unknown' ? 'unknown' : 'accepted', 'PAYSTACK_TERMINAL');
    if (eventId) await this.jobs.scheduleDelivery(reference);
  }

  private nothingSent(status: 502 | 503, why: string, paymentId: string): Error {
    const answer = { statusCode: status, message: `${why} Nothing was sent to the terminal. Try again, or take cash or Pay online.`, paymentId };
    return status === 502 ? new BadGatewayException(answer) : new ServiceUnavailableException(answer);
  }

  private mustBeFree(presence: TerminalPresence): void {
    if (presence === 'offline') throw new ConflictException({ statusCode: 409, message: OFFLINE_TEXT, terminal: 'offline' });
    if (presence === 'busy') throw new ConflictException({ statusCode: 409, message: BUSY_TEXT, terminal: 'busy' });
    if (presence !== 'free') {
      throw new ServiceUnavailableException('Paystack did not answer about the card terminal. Nothing was sent. Try again, or take cash or Pay online.');
    }
  }

  // -------------------------------------------------- back in the booth app

  /**
   * TERM-2: the operator is back from Paystack's app. Their own PENDING
   * payment is verified now, on the path the timer uses (verifyAndApply): only
   * Paystack's exact answer makes it PAID, and no answer changes nothing. Too
   * soon, ended, or without Redis: the payment is only shown, as GET does.
   */
  async check(actor: Actor, id: string): Promise<PaymentView> {
    const siteId = await this.site.getId();
    const find = () => this.prisma.payment.findFirst({ where: { id, siteId, operatorId: actor.id, provider: 'PAYSTACK_TERMINAL', ticketId: { not: null } } });
    const payment = UUID.test(id) ? await find() : null;
    if (!payment) throw new NotFoundException('Unknown payment');
    if (payment.status !== 'PENDING' || !(await this.lock.once(`payment:check:${id}`, CHECK_EVERY_MS))) {
      return this.payments.view(this.prisma, payment);
    }
    await this.settlement.verifyAndApply(payment.reference);
    return this.payments.view(this.prisma, (await find())!);
  }

  // ------------------------------------------------------------ send again

  /**
   * "Send again": the operator's own PENDING payment, the SAME request, at most
   * once in RESEND_AFTER_SECONDS. Paystack is asked first: a paid one settles
   * and nothing is sent.
   */
  async resend(actor: Actor, id: string): Promise<PaymentView> {
    const siteId = await this.site.getId();
    await locationFor(this.prisma, actor, siteId, 'BOOTH');
    const find = () => this.prisma.payment.findFirst({ where: { id, siteId, operatorId: actor.id, provider: 'PAYSTACK_TERMINAL', ticketId: { not: null } } });
    const payment = UUID.test(id) ? await find() : null;
    if (!payment) throw new NotFoundException('Unknown payment');
    const { terminalId, terminalRequestId, terminalOfflineRef, reference } = payment;
    if (payment.status !== 'PENDING') throw new ConflictException('This payment has ended. Start a new one.');
    if (!terminalId || !terminalRequestId || !terminalOfflineRef) throw new ConflictException('This payment was never sent to the terminal. Cancel it and start again.');

    const minutes = await this.settlement.windowMinutes(siteId, payment.provider);
    const [clock] = await this.prisma.$queryRaw<Array<{ over: boolean; soon: boolean }>>`
      SELECT now() >= created_at + make_interval(mins => ${minutes}::int) AS over,
             COALESCE(terminal_pushed_at > now() - make_interval(secs => ${RESEND_AFTER_SECONDS}), false) AS soon
        FROM payment WHERE id = ${id}::uuid`;
    if (clock.over) throw new ConflictException('The time for this payment is over. It is being checked; start a new one after that.');
    const tooSoon = () => new ConflictException(`It was sent less than ${RESEND_AFTER_SECONDS} seconds ago. Look at the terminal, then try again.`);
    if (clock.soon) throw tooSoon();

    // The one gateway of this payment; a payment of the other mode counts as not configured.
    const gateway = this.gateways.forPayment(payment);
    const noAnswer = () => new ServiceUnavailableException('Paystack did not answer, so nothing was sent again. Try again in a moment.');
    if (!gateway.isConfigured()) throw noAnswer();
    // The terminal first, then Paystack (as in cancel): a payment finished between the two is seen as paid.
    const terminal = this.gateways.terminal();
    const presence = await terminal.presence(terminalId);
    const answer = await gateway.verify(payment);
    if (answer.kind === 'unknown') throw noAnswer();
    if (answer.kind !== 'pending') {
      await this.settlement.verifyAndApply(reference);
      const now = await find();
      if (now!.status === 'PENDING') throw new ConflictException('Paystack reports money that does not match this ticket. Not sent again; tell the administrator.');
      return this.payments.view(this.prisma, now!);
    }
    this.mustBeFree(presence);

    // Claimed before it is sent: two taps, one push. A payment that ended meanwhile is not sent.
    await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.$executeRaw`
        UPDATE payment SET terminal_pushed_at = now(), terminal_event_id = NULL, terminal_delivered_at = NULL, updated_at = now()
         WHERE id = ${id}::uuid AND status = 'PENDING'
           AND terminal_pushed_at <= now() - make_interval(secs => ${RESEND_AFTER_SECONDS})`;
      if (claimed !== 1) throw tooSoon();
      const ticket = await tx.ticket.findUniqueOrThrow({ where: { id: payment.ticketId! }, select: { ticketNumber: true } });
      await this.audit.record({
        client: tx,
        actorId: actor.id,
        action: 'PAYMENT_TERMINAL_RESENT',
        targetType: 'payment',
        targetId: id,
        detail: { ticketNumber: ticket.ticketNumber, reference, terminalId },
      });
    });
    const pushed = await terminal.push(terminalId, { requestId: terminalRequestId, offlineRef: terminalOfflineRef, reference });
    if (pushed.outcome === 'refused') {
      // The first push may still be on the terminal: the payment stays open and is checked.
      throw new BadGatewayException('Paystack refused to send it again. Look at the terminal; this payment is still being checked.');
    }
    await this.afterPush(siteId, id, reference, pushed);
    this.logger.log(`Terminal payment ${reference} sent again by ${actor.id}`);
    return this.payments.view(this.prisma, (await find())!);
  }
}
