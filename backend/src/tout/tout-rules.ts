/**
 * TOUT-1: the pure rules of the "Cash (Tout)" page (docs/api.md, "Admin: cash (Tout)").
 *
 * Tout gives the market batches of cash "slots"; one booth cash payment uses one slot. We only
 * count: nothing here is ever read by the cash payment path, and nothing here stops, delays or
 * refuses a payment ("Tout never blocks cash").
 */

export const TOUT_MAX_SIZE = 1000;
export const TOUT_MAX_WARN = 1000;
export const TOUT_MIN_REASON = 3;
export const TOUT_MAX_REASON = 300;
/** The daily record covers at most this many Lagos days a call. */
export const TOUT_MAX_DAYS = 92;
export const TOUT_DEFAULT_DAYS = 31;
export const NO_BATCH = 'No batch recorded yet';
/** TOUT-3: pass cash is never counted for Tout; the old setting is refused. */
export const PASS_CASH_REFUSED = 'Pass cash is never counted for Tout: this setting no longer exists.';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** A batch size or cap: a whole number from 1 to 1000; otherwise the message to show. */
export function sizeError(v: unknown): string | null {
  return Number.isInteger(v) && (v as number) >= 1 && (v as number) <= TOUT_MAX_SIZE ? null : `The size is a whole number from 1 to ${TOUT_MAX_SIZE}.`;
}

/** The warning level (slots left): a whole number from 0 to 1000. */
export function warnError(v: unknown): string | null {
  return Number.isInteger(v) && (v as number) >= 0 && (v as number) <= TOUT_MAX_WARN ? null : `The warning level is a whole number from 0 to ${TOUT_MAX_WARN}.`;
}

/** The reason for undoing a handed-over mark: required, 3 to 300 characters once trimmed. */
export function undoReason(v: unknown): { reason: string } | { error: string } {
  const reason = typeof v === 'string' ? v.trim() : '';
  if (reason.length < TOUT_MIN_REASON) return { error: `Give a reason (at least ${TOUT_MIN_REASON} characters).` };
  if (reason.length > TOUT_MAX_REASON) return { error: `The reason is at most ${TOUT_MAX_REASON} characters.` };
  return { reason };
}

/** Adds [n] days to a YYYY-MM-DD calendar date (no clock, no time zone: dates only). */
export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function isDate(s: unknown): s is string {
  return typeof s === 'string' && DATE.test(s) && addDays(s, 0) === s;
}

/** The daily record's range: [from, to], defaulting to the last 31 Lagos days to [today]; at most 92. */
export function dayRange(q: { from?: string; to?: string }, today: string): { from: string; to: string } | { error: string } {
  if (q.from !== undefined && !isDate(q.from)) return { error: 'from is a date, YYYY-MM-DD.' };
  if (q.to !== undefined && !isDate(q.to)) return { error: 'to is a date, YYYY-MM-DD.' };
  const to = q.to ?? today;
  const from = q.from ?? addDays(to, -(TOUT_DEFAULT_DAYS - 1));
  if (from > to) return { error: 'from is after to.' };
  if (addDays(from, TOUT_MAX_DAYS - 1) < to) return { error: `At most ${TOUT_MAX_DAYS} days at a time.` };
  return { from, to };
}

export interface DayTotals {
  date: string;
  /** Slots Tout gave that day: the sizes of the batches started that day. */
  received: number;
  /** Cash payments counted that day, each under its own batch's rule. */
  used: number;
  usedKobo: number;
}

export interface DayRow extends DayTotals {
  carriedIn: number;
  carriedOver: number;
}

/**
 * The running balance, day by day, from the first batch's day: carried over = carried in +
 * received - used. Computed, never typed or stored. Negative when more cash was taken than Tout
 * gave slots for (over-use carries forward as a negative balance). [days] must be every day from
 * the first batch's day, in order, with no gap.
 */
export function ledger(days: DayTotals[]): DayRow[] {
  let balance = 0;
  return days.map((d) => {
    const carriedIn = balance;
    balance = carriedIn + d.received - d.used;
    return { ...d, carriedIn, carriedOver: balance };
  });
}

export interface Money {
  count: number;
  kobo: number;
}

/** TOUT-2: one Lagos day's cash, read from the cash payments themselves (no batch, no Tout table). */
export interface DayCash {
  date: string;
  tickets: Money;
  passes: Money;
}

/** A Tout field of a day row: null before the first batch's day (the page shows "—"). */
type ToutField = number | null;

export interface DayWiseRow {
  date: string;
  tickets: Money;
  passes: Money;
  total: Money;
  carriedIn: ToutField;
  received: ToutField;
  used: ToutField;
  usedKobo: ToutField;
  carriedOver: ToutField;
}

/**
 * TOUT-2: the day-wise rows. [cash] has every day of the range (zeros on a day without cash);
 * [tout] is the ledger from the first batch's day (empty when there is no batch). A day with no
 * ledger row, before the first batch's day, gets null in every Tout field: never 0.
 */
export function dayRows(cash: DayCash[], tout: DayRow[]): DayWiseRow[] {
  const byDate = new Map(tout.map((d) => [d.date, d]));
  return cash.map((c) => {
    const t = byDate.get(c.date);
    return {
      date: c.date,
      tickets: c.tickets,
      passes: c.passes,
      total: { count: c.tickets.count + c.passes.count, kobo: c.tickets.kobo + c.passes.kobo },
      carriedIn: t ? t.carriedIn : null,
      received: t ? t.received : null,
      used: t ? t.used : null,
      usedKobo: t ? t.usedKobo : null,
      carriedOver: t ? t.carriedOver : null,
    };
  });
}

export type ToutWarning = { level: 'low' | 'used-up'; text: string } | null;

/** The page's banner, from the running balance (slots left) and the warning level. Never blocks anything. */
export function warning(left: number, warnLeft: number): ToutWarning {
  if (left <= 0) {
    return { level: 'used-up', text: left === 0 ? 'Slots used up. Ask Tout for a new batch. Cash is still taken.' : `Slots used up: ${-left} over. Ask Tout for a new batch. Cash is still taken.` };
  }
  if (left <= warnLeft) return { level: 'low', text: `Ask Tout for a new batch: ${left} left.` };
  return null;
}

// ------------------------------------------------------------------ TOUT-3: the day page

/** TOUT-3: the day page's date: YYYY-MM-DD, a real date, not after [today] (Lagos); default today. */
export function dayDate(q: { date?: string }, today: string): { date: string } | { error: string } {
  if (q.date === undefined) return { date: today };
  if (!isDate(q.date)) return { error: 'date is a date, YYYY-MM-DD.' };
  if (q.date > today) return { error: 'date is not after today.' };
  return { date: q.date };
}

/** A batch as the day page needs it: its place in the pool (lo = the sizes of the batches before it). */
export interface PoolBatch {
  seq: number;
  size: number;
  lo: number;
  /** Started before the day's end (Lagos). */
  byDayEnd: boolean;
  /** Started on this day (Lagos). */
  receivedThisDay: boolean;
}

export interface Strip {
  seq: number;
  size: number;
  receivedThisDay: boolean;
  /** Boxes filled before the day began. */
  usedBefore: number;
  /** Boxes filled on the day. */
  usedThisDay: number;
  /** Boxes still empty at the day's end (today: now). */
  free: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/**
 * TOUT-3: one strip of boxes per batch for a day. The slots are ONE pool, used oldest first: the
 * counted cash ticket at position p (by paid_at, then payment id) fills box p of the pool, so a
 * batch's boxes fill in order. [before] = positions taken before the day began, [byEnd] = before
 * its end. Shown: the batches given by the day's end that had a free box when the day began, or
 * were given that day. Computed, never stored.
 */
export function strips(batches: PoolBatch[], before: number, byEnd: number): Strip[] {
  return batches
    .filter((b) => b.byDayEnd)
    .map((b) => {
      const usedBefore = clamp(before - b.lo, 0, b.size);
      const upToEnd = clamp(byEnd - b.lo, 0, b.size);
      return { seq: b.seq, size: b.size, receivedThisDay: b.receivedThisDay, usedBefore, usedThisDay: upToEnd - usedBefore, free: b.size - upToEnd };
    })
    .filter((s) => s.usedBefore < s.size || s.receivedThisDay);
}

/** "3·5": batch 3, box 5. Null for a ticket with no box (more cash tickets than slots given). */
export function slotLabel(seq: number | null, n: number | null): string | null {
  return seq === null || n === null ? null : `${seq}·${n}`;
}
