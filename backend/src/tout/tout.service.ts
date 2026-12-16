import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuditService, changes } from '../audit/audit.service';
import { PrismaService } from '../prisma.service';
import { personLabel } from '../reports/report-rules';
import { SiteService } from '../site.service';
import {
  addDays, dayDate, dayRange, dayRows, ledger, NO_BATCH, PASS_CASH_REFUSED, sizeError, slotLabel, strips, undoReason, warnError, warning,
  type DayCash, type DayTotals, type PoolBatch,
} from './tout-rules';

/**
 * TOUT-1: "Cash (Tout)" (docs/api.md, "Admin: cash (Tout)"). ADMIN only.
 *
 * THE COUNT IS NEVER STORED. It is read from the cash payments themselves. TOUT-3 (owner's
 * decision 2026-12-16, option A): the slots are ONE pool, used oldest first. A payment is counted
 * if it is booth cash for a TICKET (method CASH, status SUCCESS, ticket_id not null; pass cash
 * never, whatever a batch's old include_pass_cash says) with paid_at (the database clock) at or
 * after the first batch's moment. Counted payments are ranked by (paid_at, payment id): the id is
 * only a fixed tie-break, never shown. The batches, in order, cover the ranks one after another
 * (batch 1: 1..size1, batch 2: size1+1..size1+size2, ...): the payment at rank p fills that box. A
 * rank beyond every batch given is "over" (no box until the next batch). No counter, so no
 * increment to lose, double or fail, and nothing of Tout's inside the cash sale: the booth's cash
 * path never reads or writes a table of this module ("Tout never blocks cash", tested).
 *
 * A cash payment's paid_at is its transaction's start: two payments can commit in the other order,
 * so for a few seconds the rank of the newest ticket can still move one place. Older ranks do not.
 *
 * Reads run with a short lock timeout: if the Tout table is locked or broken, this page answers
 * "unavailable"; nothing else waits.
 *
 * The page and the answers carry batch numbers (seq) only: never a payment's or a batch's id, a
 * reference or a token. Audit rows name the batch by its number.
 */

/**
 * TOUT-3, the pool. $1 = site. b: the batches with lo = the sizes of the batches before each one.
 * c: every counted payment with its rank (pos) and its box (seq, n), or seq and n null when over.
 */
const POOL = `
  b AS (
    SELECT tb.seq, tb.size, tb.started_at,
           (coalesce(sum(tb.size) OVER (ORDER BY tb.seq), 0) - tb.size)::int AS lo
      FROM tout_batch tb WHERE tb.site_id = $1::uuid),
  q AS (
    SELECT p.id AS payment_id, p.ticket_id, p.operator_id, p.amount_kobo, p.paid_at,
           row_number() OVER (ORDER BY p.paid_at, p.id) AS pos
      FROM payment p
     WHERE p.site_id = $1::uuid AND p.method = 'CASH' AND p.status = 'SUCCESS' AND p.ticket_id IS NOT NULL
       AND p.paid_at >= (SELECT min(started_at) FROM b)),
  c AS (
    SELECT q.*, b.seq, (q.pos - b.lo)::int AS n
      FROM q LEFT JOIN b ON q.pos > b.lo AND q.pos <= b.lo + b.size)`;

const LOCK_TIMEOUT_MS = 2000;
const UNAVAILABLE = 'The Tout count is unavailable right now. Cash payments are not affected; try again in a moment.';

type Tx = Prisma.TransactionClient;
const n = (v: unknown) => Number(v ?? 0);

interface BatchRow {
  seq: number;
  size: number;
  started_at: Date;
  s_name: string | null;
  s_del: Date | null;
  handed_over_at: Date | null;
  h_name: string | null;
  h_del: Date | null;
  handed_over_count: number | null;
  handed_over_kobo: number | null;
  used: bigint | number;
  kobo: bigint | number;
}

@Injectable()
export class ToutService {
  private readonly logger = new Logger(ToutService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly site: SiteService,
    private readonly audit: AuditService,
  ) {}

  /** A read in its own transaction with a short lock timeout: a locked Tout table makes the page unavailable, never slow. */
  private async read<T>(fn: (tx: Tx, siteId: string) => Promise<T>): Promise<T> {
    const siteId = await this.site.getId();
    try {
      return await this.prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT_MS}ms'`);
        await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '${LOCK_TIMEOUT_MS * 5}ms'`);
        return fn(tx, siteId);
      });
    } catch (e) {
      if (e instanceof BadRequestException) throw e;
      // Counts only in the log: never an id, an amount or a name.
      this.logger.warn('tout: count unavailable (database answer: ' + errorCode(e) + ')');
      throw new ServiceUnavailableException(UNAVAILABLE);
    }
  }

  private async settings(tx: Tx, siteId: string) {
    const s = await tx.siteSetting.findUniqueOrThrow({
      where: { siteId },
      select: { toutBatchSize: true, toutWarnLeft: true },
    });
    return { batchSize: s.toutBatchSize, warnLeft: s.toutWarnLeft };
  }

  /** Every batch with its count and cash, newest first. */
  private async batchRows(tx: Tx, siteId: string): Promise<BatchRow[]> {
    return tx.$queryRawUnsafe<BatchRow[]>(
      `WITH ${POOL}
       SELECT tb.seq, tb.size, tb.started_at,
              su.name AS s_name, su.deleted_at AS s_del,
              tb.handed_over_at, hu.name AS h_name, hu.deleted_at AS h_del, tb.handed_over_count, tb.handed_over_kobo,
              (SELECT count(*) FROM c WHERE c.seq = tb.seq) AS used,
              (SELECT coalesce(sum(c.amount_kobo), 0) FROM c WHERE c.seq = tb.seq) AS kobo
         FROM tout_batch tb
         JOIN app_user su ON su.id = tb.started_by
         LEFT JOIN app_user hu ON hu.id = tb.handed_over_by
        WHERE tb.site_id = $1::uuid
        ORDER BY tb.seq DESC`,
      siteId,
    );
  }

  private batchView(r: BatchRow) {
    const used = n(r.used);
    const kobo = n(r.kobo);
    return {
      seq: r.seq,
      size: r.size,
      // TOUT-3: pass cash is never counted, whatever the batch's old include_pass_cash column says.
      includePassCash: false,
      startedAt: r.started_at,
      startedBy: personLabel(r.s_name, r.s_del),
      used,
      kobo,
      left: r.size - used,
      handedOver: r.handed_over_at
        ? {
            at: r.handed_over_at,
            by: personLabel(r.h_name, r.h_del),
            count: r.handed_over_count!,
            kobo: r.handed_over_kobo!,
            // Taken after the mark: what the batch holds now beyond its snapshot (payments never leave).
            after: { count: used - r.handed_over_count!, kobo: kobo - r.handed_over_kobo! },
          }
        : null,
    };
  }

  /** GET /admin/tout: the settings, the current batch, the running balance and the banner. */
  async overview() {
    return this.read(async (tx, siteId) => {
      const settings = await this.settings(tx, siteId);
      const rows = await this.batchRows(tx, siteId);
      if (rows.length === 0) return { settings, message: NO_BATCH, current: null, balance: null, warning: null };
      const [t] = await tx.$queryRawUnsafe<Array<{ received: bigint; used: bigint }>>(
        `WITH ${POOL} SELECT (SELECT coalesce(sum(size), 0) FROM b) AS received, (SELECT count(*) FROM c) AS used`,
        siteId,
      );
      const received = n(t.received);
      const used = n(t.used);
      const left = received - used;
      return {
        settings,
        message: null,
        current: this.batchView(rows[0]),
        balance: { received, used, left },
        warning: warning(left, settings.warnLeft),
      };
    });
  }

  /** GET /admin/tout/batches: every batch, newest first, with its handed-over history (marks and undos). */
  async batches() {
    return this.read(async (tx, siteId) => {
      const rows = await this.batchRows(tx, siteId);
      if (rows.length === 0) return { message: NO_BATCH, batches: [] };
      const history = await tx.$queryRawUnsafe<Array<{ target_id: string; action: string; occurred_at: Date; detail: any; u_name: string | null; u_del: Date | null }>>(
        `SELECT a.target_id, a.action::text AS action, a.occurred_at, a.detail, u.name AS u_name, u.deleted_at AS u_del
           FROM audit_log a LEFT JOIN app_user u ON u.id = a.actor_id
          WHERE a.site_id = $1::uuid AND a.target_type = 'tout_batch'
            AND a.action::text IN ('TOUT_HANDED_OVER', 'TOUT_HANDED_OVER_UNDONE')
          ORDER BY a.occurred_at, a.id`,
        siteId,
      );
      return {
        message: null,
        batches: rows.map((r) => ({
          ...this.batchView(r),
          history: history
            .filter((h) => h.target_id === String(r.seq))
            .map((h) => ({
              action: h.action === 'TOUT_HANDED_OVER' ? 'MARKED' : 'UNDONE',
              at: h.occurred_at,
              by: personLabel(h.u_name, h.u_del),
              count: typeof h.detail?.count === 'number' ? h.detail.count : null,
              kobo: typeof h.detail?.kobo === 'number' ? h.detail.kobo : null,
              reason: h.action === 'TOUT_HANDED_OVER_UNDONE' && typeof h.detail?.reason === 'string' ? h.detail.reason : null,
            })),
        })),
      };
    });
  }

  /**
   * GET /admin/tout/days: day-wise cash (TOUT-2; unchanged by TOUT-3 but for pass cash, never counted). Every Lagos day of the range, with or without a
   * batch: ticket cash, pass cash and the total, read from the cash payments themselves (the same
   * source and filters as the monthly cash). From the first batch's day on, the Tout columns too
   * (carried over is computed); before it, they are null.
   */
  async days(q: { from?: string; to?: string }) {
    return this.read(async (tx, siteId) => {
      const [{ today }] = await tx.$queryRawUnsafe<Array<{ today: string }>>(`SELECT lagos_today()::text AS today`);
      const range = dayRange(q, today);
      if ('error' in range) throw new BadRequestException(range.error);
      // paid_at bounds (Lagos midnights), so the partial index payment_cash_paid_idx serves it.
      const cash = await tx.$queryRawUnsafe<Array<{ date: string; t_n: bigint; t_k: bigint; p_n: bigint; p_k: bigint }>>(
        `WITH days AS (SELECT gs::date AS d FROM generate_series($2::date, $3::date, interval '1 day') gs),
           cash AS (SELECT lagos_date(p.paid_at) AS d, p.ticket_id IS NOT NULL AS is_ticket, p.amount_kobo
                      FROM payment p
                     WHERE p.site_id = $1::uuid AND p.method = 'CASH' AND p.status = 'SUCCESS'
                       AND p.paid_at >= ($2::date::timestamp AT TIME ZONE 'Africa/Lagos')
                       AND p.paid_at < (($3::date + 1)::timestamp AT TIME ZONE 'Africa/Lagos'))
         SELECT days.d::text AS date,
                (SELECT count(*) FROM cash WHERE cash.d = days.d AND is_ticket) AS t_n,
                (SELECT coalesce(sum(amount_kobo), 0) FROM cash WHERE cash.d = days.d AND is_ticket) AS t_k,
                (SELECT count(*) FROM cash WHERE cash.d = days.d AND NOT is_ticket) AS p_n,
                (SELECT coalesce(sum(amount_kobo), 0) FROM cash WHERE cash.d = days.d AND NOT is_ticket) AS p_k
           FROM days ORDER BY days.d`,
        siteId,
        range.from,
        range.to,
      );
      const dayCash = cash.map<DayCash>((r) => ({ date: r.date, tickets: { count: n(r.t_n), kobo: n(r.t_k) }, passes: { count: n(r.p_n), kobo: n(r.p_k) } }));
      const raw = await tx.$queryRawUnsafe<Array<{ date: string; received: bigint; used: bigint; used_kobo: bigint }>>(
        `WITH ${POOL},
           first AS (SELECT lagos_date(min(started_at)) AS d FROM b),
           days AS (SELECT gs::date AS d FROM first, generate_series(first.d, greatest(lagos_today(), $2::date, first.d), interval '1 day') gs WHERE first.d IS NOT NULL)
         SELECT days.d::text AS date,
                (SELECT coalesce(sum(b.size), 0) FROM b WHERE lagos_date(b.started_at) = days.d) AS received,
                (SELECT count(*) FROM c WHERE lagos_date(c.paid_at) = days.d) AS used,
                (SELECT coalesce(sum(c.amount_kobo), 0) FROM c WHERE lagos_date(c.paid_at) = days.d) AS used_kobo
           FROM days ORDER BY days.d`,
        siteId,
        range.to,
      );
      // No batch: the cash rows only, every Tout field null.
      const tout = ledger(raw.map<DayTotals>((r) => ({ date: r.date, received: n(r.received), used: n(r.used), usedKobo: n(r.used_kobo) })));
      return { message: raw.length === 0 ? NO_BATCH : null, from: range.from, to: range.to, days: dayRows(dayCash, tout) };
    });
  }

  /** GET /admin/tout/months: per Lagos month of [year], ticket cash, pass cash and the Tout total (kobo). */
  async months(q: { year?: string }) {
    return this.read(async (tx, siteId) => {
      const [{ today }] = await tx.$queryRawUnsafe<Array<{ today: string }>>(`SELECT lagos_today()::text AS today`);
      const year = q.year ?? today.slice(0, 4);
      if (!/^20\d{2}$/.test(year)) throw new BadRequestException('year is a year, YYYY.');
      const rows = await tx.$queryRawUnsafe<Array<{ month: string; t_n: bigint; t_k: bigint; p_n: bigint; p_k: bigint; o_n: bigint; o_k: bigint }>>(
        `WITH ${POOL},
           m AS (SELECT to_char(make_date($2::int, k, 1), 'YYYY-MM') AS month FROM generate_series(1, 12) k),
           cash AS (SELECT to_char(lagos_date(p.paid_at), 'YYYY-MM') AS month, p.ticket_id IS NOT NULL AS is_ticket, p.amount_kobo
                      FROM payment p
                     WHERE p.site_id = $1::uuid AND p.method = 'CASH' AND p.status = 'SUCCESS'
                       AND lagos_date(p.paid_at) >= make_date($2::int, 1, 1) AND lagos_date(p.paid_at) < make_date($2::int + 1, 1, 1)),
           tout AS (SELECT to_char(lagos_date(c.paid_at), 'YYYY-MM') AS month, c.amount_kobo FROM c)
         SELECT m.month,
                (SELECT count(*) FROM cash WHERE cash.month = m.month AND is_ticket) AS t_n,
                (SELECT coalesce(sum(amount_kobo), 0) FROM cash WHERE cash.month = m.month AND is_ticket) AS t_k,
                (SELECT count(*) FROM cash WHERE cash.month = m.month AND NOT is_ticket) AS p_n,
                (SELECT coalesce(sum(amount_kobo), 0) FROM cash WHERE cash.month = m.month AND NOT is_ticket) AS p_k,
                (SELECT count(*) FROM tout WHERE tout.month = m.month) AS o_n,
                (SELECT coalesce(sum(amount_kobo), 0) FROM tout WHERE tout.month = m.month) AS o_k
           FROM m ORDER BY m.month`,
        siteId,
        Number(year),
      );
      const [{ any }] = await tx.$queryRawUnsafe<Array<{ any: boolean }>>(`SELECT EXISTS (SELECT 1 FROM tout_batch WHERE site_id = $1::uuid) AS any`, siteId);
      return {
        message: any ? null : NO_BATCH,
        year: Number(year),
        months: rows.map((r) => ({
          month: r.month,
          tickets: { count: n(r.t_n), kobo: n(r.t_k) },
          passes: { count: n(r.p_n), kobo: n(r.p_k) },
          tout: { count: n(r.o_n), kobo: n(r.o_k) },
        })),
      };
    });
  }

  /**
   * GET /admin/tout/day?date=YYYY-MM-DD (TOUT-3): one Lagos day, default today. The four numbers
   * (carried in, received, used with its cash, carries over), one strip of boxes per batch, the
   * boxes short ("over") at the day's end, and that day's counted cash tickets, each with its box.
   * Ticket number, vehicle type and booth operator's name only: no plate, id, reference or token.
   */
  async day(q: { date?: string }) {
    return this.read(async (tx, siteId) => {
      // asOf: the database clock, for "numbers as at" on the printed sheet (the portal never uses its own clock).
      const [{ today, now }] = await tx.$queryRawUnsafe<Array<{ today: string; now: Date }>>(`SELECT lagos_today()::text AS today, now() AS now`);
      const d = dayDate(q, today);
      if ('error' in d) throw new BadRequestException(d.error);
      const date = d.date;
      const [{ first }] = await tx.$queryRawUnsafe<Array<{ first: string | null }>>(
        `SELECT lagos_date(min(started_at))::text AS first FROM tout_batch WHERE site_id = $1::uuid`,
        siteId,
      );
      const base = { date, today: date === today, firstDay: first, asOf: now };
      const empty = { figures: null, batches: [], over: 0, tickets: [], warning: null };
      if (first === null) return { ...base, prev: null, next: date < today ? addDays(date, 1) : null, message: NO_BATCH, ...empty };
      if (date < first) return { ...base, prev: null, next: first, message: `Counting starts on ${first}, the day of the first batch from Tout.`, ...empty };
      const prev = date > first ? addDays(date, -1) : null;
      const next = date < today ? addDays(date, 1) : null;
      // The day's bounds are Lagos midnights; every count below is from the same pool (POOL).
      const B0 = `($2::date::timestamp AT TIME ZONE 'Africa/Lagos')`;
      const B1 = `(($2::date + 1)::timestamp AT TIME ZONE 'Africa/Lagos')`;
      const [f] = await tx.$queryRawUnsafe<Array<{ rb: bigint; ub: bigint; r: bigint; ue: bigint; uk: bigint }>>(
        `WITH ${POOL}
         SELECT (SELECT coalesce(sum(size), 0) FROM b WHERE started_at < ${B0}) AS rb,
                (SELECT count(*) FROM c WHERE paid_at < ${B0}) AS ub,
                (SELECT coalesce(sum(size), 0) FROM b WHERE started_at >= ${B0} AND started_at < ${B1}) AS r,
                (SELECT count(*) FROM c WHERE paid_at < ${B1}) AS ue,
                (SELECT coalesce(sum(amount_kobo), 0) FROM c WHERE paid_at >= ${B0} AND paid_at < ${B1}) AS uk`,
        siteId,
        date,
      );
      const before = n(f.ub);
      const byEnd = n(f.ue);
      const carriedIn = n(f.rb) - before;
      const received = n(f.r);
      const used = byEnd - before;
      const carriesOver = carriedIn + received - used;
      const pool = await tx.$queryRawUnsafe<Array<{ seq: number; size: number; lo: number; started_at: Date; by_end: boolean; this_day: boolean; s_name: string | null; s_del: Date | null }>>(
        `WITH ${POOL}
         SELECT b.seq, b.size, b.lo, b.started_at, b.started_at < ${B1} AS by_end,
                b.started_at >= ${B0} AND b.started_at < ${B1} AS this_day, u.name AS s_name, u.deleted_at AS s_del
           FROM b JOIN tout_batch tb ON tb.site_id = $1::uuid AND tb.seq = b.seq JOIN app_user u ON u.id = tb.started_by
          ORDER BY b.seq`,
        siteId,
        date,
      );
      const meta = new Map(pool.map((r) => [r.seq, r]));
      const boxes = strips(pool.map<PoolBatch>((r) => ({ seq: r.seq, size: r.size, lo: r.lo, byDayEnd: r.by_end, receivedThisDay: r.this_day })), before, byEnd);
      const rows = await tx.$queryRawUnsafe<Array<{ seq: number | null; n: number | null; over_then: boolean; paid_at: Date; ticket_number: string; category_name: string; o_name: string | null; o_del: Date | null; amount_kobo: number }>>(
        `WITH ${POOL}
         SELECT c.seq, c.n, (SELECT coalesce(sum(size), 0) FROM b WHERE b.started_at <= c.paid_at) < c.pos AS over_then,
                c.paid_at, t.ticket_number, t.category_name, u.name AS o_name, u.deleted_at AS o_del, c.amount_kobo
           FROM c JOIN ticket t ON t.id = c.ticket_id JOIN app_user u ON u.id = c.operator_id
          WHERE c.paid_at >= ${B0} AND c.paid_at < ${B1}
          ORDER BY c.pos`,
        siteId,
        date,
      );
      const warnLeft = (await this.settings(tx, siteId)).warnLeft;
      return {
        ...base,
        prev,
        next,
        message: null,
        figures: { carriedIn, received, used, usedKobo: n(f.uk), carriesOver },
        batches: boxes.map((x) => {
          const m = meta.get(x.seq)!;
          return { ...x, startedAt: m.started_at, startedBy: personLabel(m.s_name, m.s_del) };
        }),
        // Boxes short at the day's end: counted tickets with no box among the batches given by then.
        over: Math.max(0, -carriesOver),
        tickets: rows.map((r) => ({
          slot: slotLabel(r.seq, r.n),
          batch: r.seq,
          box: r.n,
          overAtTheTime: r.over_then,
          at: r.paid_at,
          ticketNumber: r.ticket_number,
          vehicle: r.category_name,
          operator: personLabel(r.o_name, r.o_del),
          kobo: n(r.amount_kobo),
        })),
        warning: date === today ? warning(carriesOver, warnLeft) : null,
      };
    });
  }

  /** PATCH /admin/tout/settings: for the NEXT batch only; audited SETTINGS_CHANGED with before and after. */
  async updateSettings(body: { batchSize?: unknown; warnLeft?: unknown; includePassCash?: unknown }, actorId: string) {
    // TOUT-3: pass cash is never counted. The columns stay (no migration), unused; the setting is refused.
    if (body.includePassCash !== undefined) throw new BadRequestException(PASS_CASH_REFUSED);
    if (body.batchSize !== undefined && sizeError(body.batchSize)) throw new BadRequestException(sizeError(body.batchSize));
    if (body.warnLeft !== undefined && warnError(body.warnLeft)) throw new BadRequestException(warnError(body.warnLeft));
    const siteId = await this.site.getId();
    return this.prisma.$transaction(async (tx) => {
      const select = { toutBatchSize: true, toutWarnLeft: true } as const;
      const before = await tx.siteSetting.findUniqueOrThrow({ where: { siteId }, select });
      const after = await tx.siteSetting.update({
        where: { siteId },
        data: {
          ...(body.batchSize !== undefined ? { toutBatchSize: body.batchSize as number } : {}),
          ...(body.warnLeft !== undefined ? { toutWarnLeft: body.warnLeft as number } : {}),
        },
        select,
      });
      const changed = changes(before, after, ['toutBatchSize', 'toutWarnLeft']);
      if (Object.keys(changed).length > 0) {
        await this.audit.record({ client: tx, actorId, action: 'SETTINGS_CHANGED', targetType: 'site_setting', targetId: siteId, detail: changed });
      }
      return { batchSize: after.toutBatchSize, warnLeft: after.toutWarnLeft };
    });
  }

  /**
   * POST /admin/tout/batches: Tout gave a new batch. One per idempotency key (a double click records
   * one); batches are recorded one at a time per site (an advisory lock), numbered in order, each
   * starting after the last (the guard). include_pass_cash is always written false (TOUT-3: the
   * column stays, unused).
   */
  async startBatch(body: { size?: unknown; idempotencyKey: string }, actorId: string) {
    const siteId = await this.site.getId();
    const created = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext('tout_batch:' || $1))`, siteId);
      const replay = await tx.toutBatch.findUnique({ where: { idempotencyKey: body.idempotencyKey }, select: { siteId: true, seq: true } });
      if (replay) {
        if (replay.siteId !== siteId) throw new ConflictException('This request was already used.');
        return { created: false, seq: replay.seq };
      }
      const s = await this.settings(tx, siteId);
      const size = body.size === undefined ? s.batchSize : body.size;
      if (sizeError(size)) throw new BadRequestException(sizeError(size));
      const [{ seq }] = await tx.$queryRawUnsafe<Array<{ seq: number }>>(
        `INSERT INTO tout_batch (id, site_id, seq, size, include_pass_cash, started_at, started_by, idempotency_key, updated_at)
         SELECT gen_random_uuid(), $1::uuid, coalesce(max(seq), 0) + 1, $2::int, false, clock_timestamp(), $3::uuid, $4, now()
           FROM tout_batch WHERE site_id = $1::uuid
         RETURNING seq`,
        siteId,
        size,
        actorId,
        body.idempotencyKey,
      );
      await this.audit.record({
        client: tx,
        actorId,
        action: 'TOUT_BATCH_STARTED',
        targetType: 'tout_batch',
        targetId: String(seq),
        detail: { seq, size: size as number },
      });
      return { created: true, seq };
    });
    return { created: created.created, batch: await this.batchBySeq(created.seq) };
  }

  private async batchBySeq(seq: number) {
    const { batches } = await this.batches();
    const b = batches.find((x) => x.seq === seq);
    if (!b) throw new NotFoundException('No such batch.');
    return b;
  }

  private async lockBatch(tx: Tx, siteId: string, seq: number) {
    const [row] = await tx.$queryRawUnsafe<Array<{ id: string; size: number; handed_over_at: Date | null; handed_over_count: number | null; handed_over_kobo: number | null; latest: boolean }>>(
      `SELECT tb.id::text AS id, tb.size, tb.handed_over_at, tb.handed_over_count, tb.handed_over_kobo,
              NOT EXISTS (SELECT 1 FROM tout_batch x WHERE x.site_id = tb.site_id AND x.seq > tb.seq) AS latest
         FROM tout_batch tb WHERE tb.site_id = $1::uuid AND tb.seq = $2::int FOR UPDATE`,
      siteId,
      seq,
    );
    if (!row) throw new NotFoundException('No such batch.');
    return row;
  }

  /** PATCH /admin/tout/batches/:seq: correct the latest batch's size; audited with before and after. */
  async correctSize(seq: number, size: unknown, actorId: string) {
    if (sizeError(size)) throw new BadRequestException(sizeError(size));
    const siteId = await this.site.getId();
    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext('tout_batch:' || $1))`, siteId);
      const b = await this.lockBatch(tx, siteId, seq);
      if (!b.latest) throw new ConflictException("Only the latest batch's size can be corrected.");
      if (b.size === size) return;
      await tx.$executeRawUnsafe(`UPDATE tout_batch SET size = $2::int, updated_at = now() WHERE id = $1::uuid`, b.id, size);
      await this.audit.record({
        client: tx,
        actorId,
        action: 'TOUT_BATCH_SIZE_CHANGED',
        targetType: 'tout_batch',
        targetId: String(seq),
        detail: { seq, size: { from: b.size, to: size as number } },
      });
    });
    return this.batchBySeq(seq);
  }

  /**
   * POST /admin/tout/batches/:seq/handed-over: "cash handed over to Tout". Stores, in the same
   * statement, the batch's filled boxes and their cash at that moment (oldest first, TOUT-3). Audited.
   */
  async markHandedOver(seq: number, actorId: string) {
    const siteId = await this.site.getId();
    await this.prisma.$transaction(async (tx) => {
      const b = await this.lockBatch(tx, siteId, seq);
      if (b.handed_over_at) throw new ConflictException('This batch is already marked handed over.');
      const [snap] = await tx.$queryRawUnsafe<Array<{ count: number; kobo: number }>>(
        `WITH ${POOL},
           s AS (SELECT count(*)::int AS count, coalesce(sum(amount_kobo), 0)::int AS kobo FROM c WHERE c.seq = $2::int)
         UPDATE tout_batch tb SET handed_over_at = now(), handed_over_by = $3::uuid,
                handed_over_count = s.count, handed_over_kobo = s.kobo, updated_at = now()
           FROM s WHERE tb.id = $4::uuid
         RETURNING tb.handed_over_count AS count, tb.handed_over_kobo AS kobo`,
        siteId,
        seq,
        actorId,
        b.id,
      );
      await this.audit.record({
        client: tx,
        actorId,
        action: 'TOUT_HANDED_OVER',
        targetType: 'tout_batch',
        targetId: String(seq),
        detail: { seq, count: snap.count, kobo: snap.kobo },
      });
    });
    return this.batchBySeq(seq);
  }

  /** POST /admin/tout/batches/:seq/handed-over/undo: removes the mark and its snapshot; a reason is required; audited. */
  async undoHandedOver(seq: number, rawReason: unknown, actorId: string) {
    const r = undoReason(rawReason);
    if ('error' in r) throw new BadRequestException(r.error);
    const siteId = await this.site.getId();
    await this.prisma.$transaction(async (tx) => {
      const b = await this.lockBatch(tx, siteId, seq);
      if (!b.handed_over_at) throw new ConflictException('This batch is not marked handed over.');
      await tx.$executeRawUnsafe(
        `UPDATE tout_batch SET handed_over_at = NULL, handed_over_by = NULL, handed_over_count = NULL, handed_over_kobo = NULL, updated_at = now()
          WHERE id = $1::uuid`,
        b.id,
      );
      await this.audit.record({
        client: tx,
        actorId,
        action: 'TOUT_HANDED_OVER_UNDONE',
        targetType: 'tout_batch',
        targetId: String(seq),
        detail: { seq, reason: r.reason, count: b.handed_over_count, kobo: b.handed_over_kobo },
      });
    });
    return this.batchBySeq(seq);
  }
}

/** The database's error code only (e.g. 55P03 lock_not_available), never its message. */
function errorCode(e: unknown): string {
  const code = (e as { code?: unknown; meta?: { code?: unknown } })?.meta?.code ?? (e as { code?: unknown })?.code;
  return typeof code === 'string' && /^[A-Z0-9]{1,8}$/.test(code) ? code : 'unknown';
}
