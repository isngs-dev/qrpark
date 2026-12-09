import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { SiteService } from '../site.service';
import type { Actor } from '../auth/auth.guard';
import { directionFor } from '../users/user-rules';
import { locationFor } from '../config/gate-in-service';
import { TOKEN_PATTERN } from '../tickets/ticket-codes';
import { ScanStore, type Inspected, type ScanRecord } from './scan-store';
import { PassGateStore, type PassRead } from './pass-gate-store';

/**
 * Validate (exit) and check (read) a scanned ticket. docs/api.md, "Scans".
 *
 * Order, for both:
 *   1. The operator's location (in service, of the job's kind). Refused:
 *      400, nothing written. Not a scan.
 *   2. The token's SHAPE, before any database lookup. Wrong shape:
 *      INVALID_QR, recorded with no ticket.
 *   3. Validate: ScanStore.consume, the one conditional UPDATE (PAID, not
 *      validated, not expired). If it changed nothing, ScanStore.inspect (a
 *      read) says why. Check: ScanStore.inspect only; never consume.
 *   4. The scan record, in the SAME transaction as the consume, so a
 *      validated ticket always has its record and a failed record leaves it
 *      NOT_VALIDATED.
 *
 * Why, in this order: VALIDATED -> ALREADY_USED; expired -> EXPIRED;
 * UNPAID -> PAYMENT_REQUIRED; no ticket -> NOT_FOUND. A ticket that reads
 * PAID, not validated and not expired after consume changed nothing is 503
 * "cannot verify" at exit, never VALID.
 *
 * The scanned token is never logged, never echoed and never in an error.
 *
 * PASS-3: two ways in, one code path for tickets.
 *   mode 'tickets'  POST /tickets/validate and /tickets/check, the old apps'
 *                   endpoints. A ticket: exactly as before. A live pass token:
 *                   PASS_NEEDS_NEW_APP, the scan row only; no visit is touched,
 *                   and an old app shows "Cannot verify".
 *   mode 'gates'    POST /scans/exit and /scans/check, the PASS-3 app's. A
 *                   ticket: the same code as above, so the same answer. A pass:
 *                   exit closes its visit (never refused; flagged when
 *                   expired, unmatched or a duplicate), check reads it.
 * POST /scans/entry opens a pass visit (entry()). A ticket there is NOT_A_PASS.
 * A token is looked up as a ticket first; the pass table is read only when no
 * ticket has it (0010 keeps a token out of both tables).
 */

export type ScanMode = 'tickets' | 'gates';

type Result = ScanRecord['result'];
type Base = Omit<ScanRecord, 'ticketId' | 'result'>;

@Injectable()
export class ScansService {
  private readonly logger = new Logger(ScansService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly site: SiteService,
    private readonly store: ScanStore,
    private readonly passes: PassGateStore,
  ) {}

  async validate(actor: Actor, scanned: string, deviceRef: string, mode: ScanMode = 'tickets') {
    const siteId = await this.site.getId();
    const gate = await locationFor(this.prisma, actor, siteId, 'EXIT');
    const token = scanned.trim();
    const base: Base = { siteId, kind: 'EXIT', gateId: gate.id, operatorId: actor.id, deviceRef };

    if (!TOKEN_PATTERN.test(token)) return this.recordOnly(base, 'INVALID_QR', gate.code);

    const answer = await this.prisma.$transaction(
      async (tx) => {
        const closed = await this.store.consume(tx, { siteId, token, gateId: gate.id, operatorId: actor.id });
        if (closed) {
          const { occurredAt } = await this.store.record(tx, { ...base, ticketId: closed.ticketId, result: 'VALID' });
          const { ticketId: _id, usedAt: _at, ...ticket } = closed;
          return { result: 'VALID' as const, scannedAt: occurredAt, ticket, ticketNumber: closed.ticketNumber };
        }
        const found = await this.store.inspect(tx, { siteId, token });
        if (found && reason(found) === null) {
          // consume should have validated it. Do not guess; never approve.
          throw new ServiceUnavailableException('Cannot verify this ticket. Try again; do not let the vehicle out.');
        }
        if (!found) {
          const passId = await this.passes.findLive(tx, { siteId, token });
          if (passId) return mode === 'gates' ? this.passExit(tx, base, passId) : this.needsNewApp(tx, base, passId);
        }
        return this.refusal(tx, base, found, actor.id);
      },
      { timeout: 15_000 },
    );

    this.logger.log(`EXIT ${answer.result} ${subject(answer)} at ${gate.code} by ${actor.id}`);
    const { ticketNumber: _n, passId: _p, ...response } = answer as typeof answer & { passId?: string };
    return response;
  }

  async check(actor: Actor, scanned: string, deviceRef: string, mode: ScanMode = 'tickets') {
    const siteId = await this.site.getId();
    const kind = directionFor(actor.role);
    if (!kind) throw new BadRequestException('This account has no operator job');
    const gate = await locationFor(this.prisma, actor, siteId, kind);
    const token = scanned.trim();
    const base: Base = { siteId, kind: 'CHECK', gateId: gate.id, operatorId: actor.id, deviceRef };

    if (!TOKEN_PATTERN.test(token)) return this.recordOnly(base, 'INVALID_QR', gate.code);

    const answer = await this.prisma.$transaction(async (tx) => {
      const found = await this.store.inspect(tx, { siteId, token });
      if (found && reason(found) === null) {
        const { occurredAt } = await this.store.record(tx, { ...base, ticketId: found.ticketId, result: 'ACTIVE' });
        return { result: 'ACTIVE' as const, scannedAt: occurredAt, ticket: found.summary, ticketNumber: found.summary.ticketNumber };
      }
      if (!found) {
        const passId = await this.passes.findLive(tx, { siteId, token });
        if (passId) return mode === 'gates' ? this.passCheck(tx, base, passId, actor.id) : this.needsNewApp(tx, base, passId);
      }
      return this.refusal(tx, base, found, actor.id);
    });

    this.logger.log(`CHECK ${answer.result} ${subject(answer)} at ${gate.code} by ${actor.id}`);
    const { ticketNumber: _n, passId: _p, ...response } = answer as typeof answer & { passId?: string };
    return response;
  }

  /**
   * PASS-3, POST /scans/entry: a pass scanned in at an entry gate. Opens one
   * visit (PassGateStore.enter, one statement) or says why not: cancelled,
   * not valid today, already inside. A ticket here is NOT_A_PASS.
   */
  async entry(actor: Actor, scanned: string, deviceRef: string) {
    const siteId = await this.site.getId();
    const gate = await locationFor(this.prisma, actor, siteId, 'ENTRY');
    const token = scanned.trim();
    const base: Base = { siteId, kind: 'ENTRY', gateId: gate.id, operatorId: actor.id, deviceRef };

    if (!TOKEN_PATTERN.test(token)) return this.recordOnly(base, 'INVALID_QR', gate.code);

    const answer = await this.prisma.$transaction(
      async (tx) => {
        const ticket = await this.store.inspect(tx, { siteId, token });
        if (ticket) {
          const { occurredAt } = await this.store.record(tx, { ...base, ticketId: ticket.ticketId, result: 'NOT_A_PASS' });
          return { result: 'NOT_A_PASS' as const, scannedAt: occurredAt, ticketNumber: ticket.summary.ticketNumber };
        }
        const passId = await this.passes.findLive(tx, { siteId, token });
        if (!passId) {
          const { occurredAt } = await this.store.record(tx, { ...base, ticketId: null, result: 'NOT_FOUND' });
          return { result: 'NOT_FOUND' as const, scannedAt: occurredAt, ticketNumber: null };
        }
        return this.passEntry(tx, base, passId, actor.id);
      },
      { timeout: 15_000 },
    );

    this.logger.log(`ENTRY ${answer.result} ${subject(answer)} at ${gate.code} by ${actor.id}`);
    const { ticketNumber: _n, passId: _p, ...response } = answer as typeof answer & { passId?: string };
    return response;
  }

  // ------------------------------------------------------------------ passes

  private async passEntry(tx: Tx, base: Base, passId: string, actorId: string) {
    const visit = await this.passes.enter(tx, { passId, gateId: base.gateId, operatorId: base.operatorId, deviceRef: base.deviceRef });
    const read = await this.passes.read(tx, passId);
    if (visit) return this.passAnswer(tx, base, read, 'PASS_IN', {});
    if (read.cancelled) return this.passAnswer(tx, base, read, 'PASS_CANCELLED', {});
    if (!read.coverage.validToday) return this.passAnswer(tx, base, read, 'PASS_EXPIRED', expiredDates(read));
    const open = await this.passes.openVisit(tx, passId, actorId);
    if (open) {
      return this.passAnswer(tx, base, read, 'PASS_INSIDE', {
        insideSince: open.enteredAt,
        entryGate: open.entryGate,
        insideByYou: open.enteredByYouRecently,
      });
    }
    // enter changed nothing, yet nothing explains why. Do not guess; never let in.
    throw new ServiceUnavailableException('Cannot verify this pass. Try again; do not let the vehicle in on this screen.');
  }

  /**
   * Exit never traps a car: every live pass is let out. The open visit is
   * closed by ONE conditional UPDATE (flagged when the pass is not valid
   * today). With none open: DUPLICATE_EXIT when this pass left through a GATE
   * within 2 minutes (an admin close does not count), else NO_OPEN_ENTRY. The
   * pass row lock orders two exits of one pass, so of two at once with no open
   * visit, one is NO_OPEN_ENTRY and the other its duplicate.
   */
  private async passExit(tx: Tx, base: Base, passId: string) {
    await this.passes.lockPass(tx, passId);
    const input = { passId, gateId: base.gateId, operatorId: base.operatorId, deviceRef: base.deviceRef };
    const closed = await this.passes.closeOpen(tx, input);
    const read = await this.passes.read(tx, passId);
    if (closed) {
      const visit = { enteredAt: closed.enteredAt, entryGate: closed.entryGate };
      return closed.expiredAtExit
        ? this.passAnswer(tx, base, read, 'PASS_OUT_FLAGGED', { flag: 'EXPIRED' as const, ...visit })
        : this.passAnswer(tx, base, read, 'PASS_OUT', visit);
    }
    const last = await this.passes.lastGateExit(tx, passId);
    const row = await this.passes.unmatched(tx, {
      ...input,
      siteId: base.siteId,
      kind: last ? 'DUPLICATE_EXIT' : 'NO_OPEN_ENTRY',
      duplicateOf: last?.id ?? null,
    });
    return last
      ? this.passAnswer(tx, base, read, 'PASS_OUT_FLAGGED', {
          flag: 'DUPLICATE_EXIT' as const,
          alsoExpired: row.expiredAtExit,
          previousExitAt: last.exitedAt,
          previousExitGate: last.exitGate,
        })
      : this.passAnswer(tx, base, read, 'PASS_OUT_FLAGGED', { flag: 'NO_OPEN_ENTRY' as const, alsoExpired: row.expiredAtExit });
  }

  /** Read-only: the scan row is the only write. */
  private async passCheck(tx: Tx, base: Base, passId: string, actorId: string) {
    const read = await this.passes.read(tx, passId);
    if (read.cancelled) return this.passAnswer(tx, base, read, 'PASS_CANCELLED', {});
    if (!read.coverage.validToday) return this.passAnswer(tx, base, read, 'PASS_EXPIRED', expiredDates(read));
    const open = await this.passes.openVisit(tx, passId, actorId);
    return this.passAnswer(
      tx,
      base,
      read,
      'PASS_OK',
      open ? { inside: true, insideSince: open.enteredAt, entryGate: open.entryGate } : { inside: false },
    );
  }

  /** An old app's endpoint was sent a pass: the scan row only. The old app shows "Cannot verify". */
  private async needsNewApp(tx: Tx, base: Base, passId: string) {
    const { occurredAt } = await this.store.record(tx, { ...base, ticketId: null, passId, result: 'PASS_NEEDS_NEW_APP' });
    return { result: 'PASS_NEEDS_NEW_APP' as const, scannedAt: occurredAt, ticketNumber: null, passId };
  }

  /** Records the scan and words the reply: the five operator fields, never phone, email, receipt, id or token. */
  private async passAnswer<R extends 'PASS_IN' | 'PASS_OUT' | 'PASS_OUT_FLAGGED' | 'PASS_INSIDE' | 'PASS_EXPIRED' | 'PASS_CANCELLED' | 'PASS_OK', X extends object>(
    tx: Tx,
    base: Base,
    read: PassRead,
    result: R,
    extra: X,
  ) {
    const { occurredAt } = await this.store.record(tx, { ...base, ticketId: null, passId: read.passId, result });
    return { result, scannedAt: occurredAt, pass: read.summary, ...extra, ticketNumber: null, passId: read.passId };
  }

  /** NOT_FOUND, ALREADY_USED, EXPIRED or PAYMENT_REQUIRED, recorded. */
  private async refusal(tx: Parameters<ScanStore['record']>[0], base: Base, found: Inspected | null, actorId: string) {
    if (!found) {
      const { occurredAt } = await this.store.record(tx, { ...base, ticketId: null, result: 'NOT_FOUND' });
      return { result: 'NOT_FOUND' as const, scannedAt: occurredAt, ticketNumber: null };
    }
    const result = reason(found)!;
    const { occurredAt } = await this.store.record(tx, { ...base, ticketId: found.ticketId, result });
    const common = { scannedAt: occurredAt, ticket: found.summary, ticketNumber: found.summary.ticketNumber };
    if (result === 'ALREADY_USED') {
      return {
        result,
        ...common,
        usedAt: found.usedAt,
        usedGate: found.usedGate,
        usedBy: found.usedBy ? { name: found.usedBy.name, username: found.usedBy.username } : null,
        usedByYou: found.usedBy?.id === actorId,
      };
    }
    if (result === 'EXPIRED') return { result, ...common, validUntil: found.summary.validUntil };
    return { result, ...common };
  }

  private async recordOnly(base: Base, result: Result, gateCode: string) {
    const { occurredAt } = await this.store.record(this.prisma, { ...base, ticketId: null, result });
    this.logger.log(`${base.kind} ${result} at ${gateCode} by ${base.operatorId}`);
    return { result, scannedAt: occurredAt };
  }
}

type Tx = Parameters<ScanStore['record']>[0];

/** The log line's subject: a ticket number or a pass id; never a plate, a name or a token. */
function subject(answer: { ticketNumber: string | null; passId?: string }): string {
  return answer.passId ? `pass ${answer.passId}` : `ticket ${answer.ticketNumber ?? '-'}`;
}

function expiredDates(read: PassRead) {
  return { validUntil: read.coverage.validUntil, validFrom: read.coverage.validFrom };
}

/** Why a found ticket cannot leave, in precedence order; null when it is paid, unused and valid today. */
function reason(found: Inspected): 'ALREADY_USED' | 'EXPIRED' | 'PAYMENT_REQUIRED' | null {
  const t = found.summary;
  if (t.validationStatus === 'VALIDATED') return 'ALREADY_USED';
  if (t.state === 'EXPIRED') return 'EXPIRED';
  if (t.paymentStatus !== 'PAID') return 'PAYMENT_REQUIRED';
  return null;
}
