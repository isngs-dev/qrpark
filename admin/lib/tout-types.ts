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

export interface ToutSettings {
  batchSize: number;
  warnLeft: number;
  includePassCash: boolean;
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
