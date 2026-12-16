import { naira } from './config-types.ts';

/**
 * TOUT-1: "Cash (Tout)". The backend counts and sums everything (from the cash payments
 * themselves) and sets every amount; this page only shows it. Nothing here computes a count or an
 * amount: the lines below only put the backend's numbers into words. A batch is named by its
 * number; the answers carry no id, token or reference.
 */

export const NO_BATCH = 'No batch recorded yet';
export const MAX_REASON = 300;
export const MIN_REASON = 3;

/** TOUT-3: no pass-cash setting (pass cash is never counted for Tout). */
export interface ToutSettings {
  batchSize: number;
  warnLeft: number;
}

export interface HandedOver {
  at: string;
  by: string;
  count: number;
  kobo: number;
  after: { count: number; kobo: number };
}

export interface ToutBatch {
  seq: number;
  size: number;
  includePassCash: boolean;
  startedAt: string;
  startedBy: string;
  used: number;
  kobo: number;
  left: number;
  handedOver: HandedOver | null;
  history?: Array<{ action: 'MARKED' | 'UNDONE'; at: string; by: string; count: number | null; kobo: number | null; reason: string | null }>;
}

export interface ToutOverview {
  settings: ToutSettings;
  message: string | null;
  current: ToutBatch | null;
  balance: { received: number; used: number; left: number } | null;
  warning: { level: 'low' | 'used-up'; text: string } | null;
}

export interface Money {
  count: number;
  kobo: number;
}

/**
 * TOUT-2: one row of "Day-wise cash". The cash is every cash payment of that Lagos day; the five
 * Tout fields are null before the first batch's day (shown "—").
 */
export interface ToutDay {
  date: string;
  tickets: Money;
  passes: Money;
  total: Money;
  carriedIn: number | null;
  received: number | null;
  used: number | null;
  usedKobo: number | null;
  carriedOver: number | null;
}

export interface ToutMonth {
  month: string;
  tickets: { count: number; kobo: number };
  passes: { count: number; kobo: number };
  tout: { count: number; kobo: number };
}

const plural = (n: number, one: string, many: string) => `${n} ${Math.abs(n) === 1 ? one : many}`;

/** "12 of 50 used · 38 left", or "52 of 50 used · 2 over". */
export function usedLine(b: Pick<ToutBatch, 'size' | 'used' | 'left'>): string {
  const rest = b.left >= 0 ? `${b.left} left` : `${-b.left} over`;
  return `${b.used} of ${b.size} used · ${rest}`;
}

/** The running balance: "38 slots left", "0 slots left", or "2 slots over" (owed beyond what Tout gave). */
export function balanceLine(left: number): string {
  return left >= 0 ? `${plural(left, 'slot', 'slots')} left` : `${plural(-left, 'slot', 'slots')} over`;
}

/** "handed over: N slots, ₦X" (the snapshot taken when the mark was set). */
export function handedOverLine(h: Pick<HandedOver, 'count' | 'kobo'>): string {
  return `handed over: ${plural(h.count, 'slot', 'slots')}, ${naira(h.kobo)}`;
}

/** "taken after the mark: N payments, ₦Y", or null when nothing was taken after it. */
export function afterLine(h: Pick<HandedOver, 'after'>): string | null {
  if (h.after.count === 0) return null;
  return `taken after the mark: ${plural(h.after.count, 'payment', 'payments')}, ${naira(h.after.kobo)}`;
}

/** The undo reason as the backend wants it: 3 to 300 characters once trimmed; else the message. */
export function reasonError(typed: string): string | null {
  const r = typed.trim();
  if (r.length < MIN_REASON) return `Give a reason (at least ${MIN_REASON} characters).`;
  if (r.length > MAX_REASON) return `The reason is at most ${MAX_REASON} characters.`;
  return null;
}

/** A whole number typed in a form, within [min, max]; null otherwise. */
export function wholeNumber(typed: string, min: number, max: number): number | null {
  const t = typed.trim();
  if (!/^\d{1,4}$/.test(t)) return null;
  const n = Number(t);
  return n >= min && n <= max ? n : null;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** "December 2026" for "2026-12": calendar words only, no clock. */
export function monthLabel(month: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) return month;
  return `${MONTHS[Number(m[2]) - 1]} ${m[1]}`;
}

/** One line of a batch's handed-over history: a mark with its snapshot, or an undo with its reason. */
export function historyLine(h: NonNullable<ToutBatch['history']>[number]): string {
  if (h.action === 'UNDONE') return `undone: "${h.reason ?? ''}"`;
  if (h.count === null || h.kobo === null) return 'marked';
  return `marked (${plural(h.count, 'slot', 'slots')}, ${naira(h.kobo)})`;
}

/** TOUT-2: the dash shown for a Tout field before the first batch's day. */
export const DASH = '—';

/** A Tout number of the day-wise table: the number, or "—" when the backend sends null. Never 0 for null. */
export function toutCell(v: number | null | undefined): string {
  return v === null || v === undefined ? DASH : String(v);
}

/** The Used cell: "12 slots (₦6,000.00)"; "—" before the first batch's day. */
export function usedCell(used: number | null | undefined, usedKobo: number | null | undefined): string {
  if (used === null || used === undefined || usedKobo === null || usedKobo === undefined) return DASH;
  return `${plural(used, 'slot', 'slots')} (${naira(usedKobo)})`;
}

/** A cash cell: "₦15,500.00 (31)", as the monthly table; "—" if the backend did not send it. */
export function cashCell(m: Money | null | undefined): string {
  return m ? `${naira(m.kobo)} (${m.count})` : DASH;
}

// ------------------------------------------------------------------ TOUT-3: the day page

/** "Cash tickets from now on use these slots; earlier cash is not counted" (the first batch's confirm). */
export const FIRST_BATCH_CONFIRM = 'Cash tickets from now on use these slots; earlier cash is not counted.';

/** Today only: a payment is timed when it starts and counted when it is saved. */
export const MOVING_NOTE = 'Slot numbers of the newest tickets can still move a place for a few seconds: a payment is timed when it starts and counted when it is saved. Earlier days never change.';

export interface ToutStrip {
  seq: number;
  size: number;
  receivedThisDay: boolean;
  usedBefore: number;
  usedThisDay: number;
  free: number;
  startedAt: string;
  startedBy: string;
}

export interface ToutDayTicket {
  slot: string | null;
  batch: number | null;
  box: number | null;
  overAtTheTime: boolean;
  at: string;
  ticketNumber: string;
  vehicle: string;
  operator: string;
  kobo: number;
}

export interface ToutDaySheet {
  date: string;
  today: boolean;
  firstDay: string | null;
  /** The database clock when the backend answered: "numbers as at" on the printed sheet. */
  asOf: string;
  prev: string | null;
  next: string | null;
  message: string | null;
  figures: { carriedIn: number; received: number; used: number; usedKobo: number; carriesOver: number } | null;
  batches: ToutStrip[];
  over: number;
  tickets: ToutDayTicket[];
  warning: { level: 'low' | 'used-up'; text: string } | null;
}

/** The day page's address. Dates only (YYYY-MM-DD); anything else goes nowhere. */
export function dayHref(date: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(date) ? `/tout/day/${date}` : '/tout';
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "Tue 15 Dec 2026" for "2026-12-15": the calendar only (the date is already the backend's Lagos day). */
export function weekdayLabel(date: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return date;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (d.toISOString().slice(0, 10) !== date) return date;
  return `${WEEKDAYS[d.getUTCDay()]} ${Number(m[3])} ${SHORT_MONTHS[Number(m[2]) - 1]} ${m[1]}`;
}

const CLOCK = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Lagos', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/** A backend instant as a Lagos clock time, "13:42". */
export function lagosClock(iso: string): string {
  const p = Object.fromEntries(CLOCK.formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return `${p.hour}:${p.minute}`;
}

/** The one-line answer: slots left (or over), and that they carry into tomorrow (today: so far). */
export function heroLine(f: { carriesOver: number }, today: boolean): string {
  if (f.carriesOver < 0) {
    const over = `${plural(-f.carriesOver, 'slot', 'slots')} over`;
    return today ? `${over} · more cash tickets than slots from Tout (so far)` : `${over} at the end of the day · more cash tickets than slots from Tout`;
  }
  return today ? `${plural(f.carriesOver, 'slot', 'slots')} left · carries to tomorrow (so far)` : `${plural(f.carriesOver, 'slot', 'slots')} carried over to the next day`;
}

/** "+ 50", "− 12", "0": the received and used figures as the page shows them. */
export function signed(n: number, sign: '+' | '−'): string {
  return n === 0 ? '0' : `${sign} ${n}`;
}

export type BoxState = 'before' | 'day' | 'free';

/** A batch's boxes, 1 to size, filled in order (oldest first): used before the day, used on it, free. */
export function boxes(s: Pick<ToutStrip, 'size' | 'usedBefore' | 'usedThisDay'>): Array<{ n: number; state: BoxState }> {
  return Array.from({ length: s.size }, (_, i) => ({
    n: i + 1,
    state: i < s.usedBefore ? 'before' : i < s.usedBefore + s.usedThisDay ? 'day' : 'free',
  }));
}

/** The Slot cell: "3·5"; "over" (no slot yet); "over · later 4·1" (no slot when taken, one now). */
export function slotCell(t: Pick<ToutDayTicket, 'slot' | 'overAtTheTime'>): string {
  if (t.slot === null) return 'over';
  return t.overAtTheTime ? `over · later ${t.slot}` : t.slot;
}

/** "batch 3 · 50 slots · given 15 Dec 2026, 09:10 by Ada". */
export function stripTitle(s: Pick<ToutStrip, 'seq' | 'size' | 'startedAt' | 'startedBy'>, given: string): string {
  return `Batch ${s.seq} · ${plural(s.size, 'slot', 'slots')} · given ${given} by ${s.startedBy}`;
}

/** The used figure's line: "12 cash tickets · ₦8,500.00". */
export function usedSub(used: number, usedKobo: number): string {
  return `${plural(used, 'cash ticket', 'cash tickets')} · ${naira(usedKobo)}`;
}

/** "7 + 50 − 12": how the carried-over figure is made (the backend computed it). */
export function sumLine(f: { carriedIn: number; received: number; used: number }): string {
  return `${f.carriedIn} + ${f.received} − ${f.used}`;
}
