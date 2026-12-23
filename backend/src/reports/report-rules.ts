import { BadRequestException } from '@nestjs/common';

/**
 * Pure rules behind the admin reports (Sprint 5a), tested in
 * report-rules.test.ts. No I/O here.
 */

/**
 * Hardening H5: a CSV covers at most this many Lagos days (about three
 * months) and needs both dates. The CSV is streamed, so this is the owner's
 * choice of range, not a memory guard.
 */
export const CSV_MAX_DAYS = 92;

/** A JSON report page covers at most this many Lagos days (as before H5). */
export const JSON_MAX_DAYS = 366;

/**
 * Hardening H5: the most data rows one CSV holds, Excel's limit (1,048,576
 * rows less the header). More is refused with the count, never cut short.
 */
export const EXCEL_MAX_ROWS = 1_048_575;

/** Paging for the list routes. */
export const PAGE_SIZE_DEFAULT = 50;
export const PAGE_SIZE_MAX = 200;

// ---------------------------------------------------------------- money

/** Integer kobo as plain naira for a CSV number cell: "1234.56". String work only, no grouping. */
export function nairaPlain(kobo: number | bigint): string {
  if (typeof kobo === 'number' && !Number.isSafeInteger(kobo)) throw new Error('kobo must be a safe integer');
  const digits = kobo.toString();
  if (digits.startsWith('-')) throw new Error('kobo must not be negative');
  const padded = digits.padStart(3, '0');
  return `${padded.slice(0, -2)}.${padded.slice(-2)}`;
}

// ---------------------------------------------------------------- CSV

export type CellKind = 'text' | 'amount' | 'int';

const FORMULA_START = /^[=+\-@\t\r]/;
const AMOUNT = /^\d+\.\d{2}$/;
const INT = /^\d+$/;

/**
 * One CSV cell. Text that a spreadsheet could read as a formula (starting with
 * = + - @, a tab or a CR) gets a leading apostrophe; amount and integer cells
 * are never touched, and must be plain non-negative numbers.
 */
export function csvCell(value: string | number | null | undefined, kind: CellKind): string {
  if (value === null || value === undefined) return '';
  const text = String(value);
  if (kind === 'amount' && !AMOUNT.test(text)) throw new Error('not an amount');
  if (kind === 'int' && !INT.test(text)) throw new Error('not an integer');
  if (kind !== 'text') return text;
  const safe = FORMULA_START.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) || /^\s|\s$/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** A whole CSV: UTF-8 byte-order mark (Excel reads the ₦ and accents), CRLF line ends. */
export function csvDocument(header: string[], rows: string[][]): string {
  const head = header.map((h) => csvCell(h, 'text')).join(',');
  return '﻿' + [head, ...rows.map((r) => r.join(','))].map((l) => `${l}\r\n`).join('');
}

// ---------------------------------------------------------------- time

const LAGOS = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Africa/Lagos', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

/** Lagos's offset from UTC in ms during the UTC hour starting at [hourMs], from Intl (the time-zone database). */
function lagosOffsetMs(hourMs: number): number {
  const p = Object.fromEntries(LAGOS.formatToParts(new Date(hourMs)).map((x) => [x.type, Number(x.value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - hourMs;
}

/**
 * Offsets per UTC hour, so a 50,000-row CSV makes a few hundred Intl calls, not
 * 150,000 (Sprint 5a speed check). Time-zone offsets change on whole hours.
 */
const OFFSETS = new Map<number, number>();

const two = (v: number) => String(v).padStart(2, '0');

/** A backend instant as Lagos time, "YYYY-MM-DD HH:MM"; "" for none. */
export function lagosStamp(at: Date | null | undefined): string {
  if (!at) return '';
  const ms = at.getTime();
  const hour = Math.floor(ms / 3_600_000) * 3_600_000;
  let offset = OFFSETS.get(hour);
  if (offset === undefined) {
    if (OFFSETS.size > 20_000) OFFSETS.clear();
    offset = lagosOffsetMs(hour);
    OFFSETS.set(hour, offset);
  }
  const l = new Date(ms + offset);
  return `${l.getUTCFullYear()}-${two(l.getUTCMonth() + 1)}-${two(l.getUTCDate())} ${two(l.getUTCHours())}:${two(l.getUTCMinutes())}`;
}

// ---------------------------------------------------------------- date ranges

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function realDay(s: string): boolean {
  if (!DAY.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
}

/** Every Lagos day from [r.from] to [r.to], in order: calendar work on the dates alone, no clock. */
export function daysOf(r: { from: string; to: string }): string[] {
  const days: string[] = [];
  for (let at = Date.parse(`${r.from}T00:00:00Z`), end = Date.parse(`${r.to}T00:00:00Z`); at <= end; at += 86_400_000) {
    days.push(new Date(at).toISOString().slice(0, 10));
  }
  return days;
}

// ---------------------------------------------------------------- UI-1 Finance analytics

export type BucketKind = 'day' | 'week' | 'month';

/** The trend's bucket, chosen from the range: by day up to 31 days, by week up to 120, by month beyond. */
export function bucketKind(r: { from: string; to: string }): BucketKind {
  const days = daysBetween(r.from, r.to);
  return days <= 31 ? 'day' : days <= 120 ? 'week' : 'month';
}

const dayAfter = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/**
 * The buckets that cover [r] exactly, in order. A week runs Monday to Sunday,
 * a month from its 1st; the first and last are clipped to the range.
 */
export function bucketsOf(r: { from: string; to: string }, kind: BucketKind): Array<{ start: string; end: string }> {
  const out: Array<{ start: string; end: string }> = [];
  let start = r.from;
  for (const day of daysOf(r)) {
    const next = dayAfter(day);
    const closes =
      day === r.to ||
      (kind === 'day') ||
      (kind === 'week' && new Date(`${next}T00:00:00Z`).getUTCDay() === 1) ||
      (kind === 'month' && next.endsWith('-01'));
    if (closes) {
      out.push({ start, end: day });
      start = next;
    }
  }
  return out;
}

type MoneyRow = { count: number; kobo: number };
type SplitRow = { cash: MoneyRow; card: MoneyRow; transfer: MoneyRow; terminal: MoneyRow; total: MoneyRow };

/** Days (each with its split) summed into [buckets], in whole kobo. Days outside every bucket are not counted. */
export function sumIntoBuckets(days: Array<{ day: string } & SplitRow>, buckets: Array<{ start: string; end: string }>) {
  const add = (a: MoneyRow, b: MoneyRow) => ({ count: a.count + b.count, kobo: a.kobo + b.kobo });
  return buckets.map((b) => {
    const zero = { count: 0, kobo: 0 };
    let split: SplitRow = { cash: zero, card: zero, transfer: zero, terminal: zero, total: zero };
    for (const d of days) {
      if (d.day < b.start || d.day > b.end) continue;
      split = { cash: add(split.cash, d.cash), card: add(split.card, d.card), transfer: add(split.transfer, d.transfer), terminal: add(split.terminal, d.terminal), total: add(split.total, d.total) };
    }
    return { start: b.start, end: b.end, ...split };
  });
}

/** The range of the same number of days that ends the day before [r] starts. */
export function previousRange(r: { from: string; to: string }): { from: string; to: string } {
  const n = daysBetween(r.from, r.to);
  const shift = (day: string, k: number) => new Date(Date.parse(`${day}T00:00:00Z`) + k * 86_400_000).toISOString().slice(0, 10);
  return { from: shift(r.from, -n), to: shift(r.from, -1) };
}

/** The average payment in whole kobo, rounded half up with integers only; null with no payment. */
export function averageKobo(m: MoneyRow): number | null {
  if (m.count === 0) return null;
  return Number((2n * BigInt(m.kobo) + BigInt(m.count)) / (2n * BigInt(m.count)));
}

/**
 * A report's Lagos-day range. JSON: defaults to today, at most JSON_MAX_DAYS.
 * CSV: both dates required, at most CSV_MAX_DAYS. [today] is the database's
 * Lagos date.
 */
export function parseRange(q: { from?: string; to?: string }, today: string, csv: boolean): { from: string; to: string } {
  if (csv && (!q.from || !q.to)) throw new BadRequestException('A CSV needs from and to (YYYY-MM-DD, Lagos days).');
  const from = q.from ?? q.to ?? today;
  const to = q.to ?? q.from ?? today;
  if (!realDay(from) || !realDay(to)) throw new BadRequestException('from and to must be dates: YYYY-MM-DD.');
  if (from > to) throw new BadRequestException('from must not be after to.');
  const days = daysBetween(from, to);
  if (csv && days > CSV_MAX_DAYS) {
    throw new BadRequestException(`A CSV covers at most ${CSV_MAX_DAYS} days (about three months). Choose a shorter range.`);
  }
  if (days > JSON_MAX_DAYS) throw new BadRequestException(`A report covers at most ${JSON_MAX_DAYS} days.`);
  return { from, to };
}

const grouped = (v: number) => v.toLocaleString('en-US');

/** null when [rows] may go into one CSV (at most [limit], Excel's by default); otherwise why not, with the count. */
export function rowLimitProblem(rows: number, limit: number = EXCEL_MAX_ROWS): string | null {
  return rows > limit
    ? `This range has ${grouped(rows)} rows; a CSV holds at most ${grouped(limit)} (the most Excel can open). Choose a shorter range, for example one month at a time.`
    : null;
}

// ---------------------------------------------------------------- people

/** An operator as reports show them; a deleted one stays, marked. */
export function personLabel(name: string | null | undefined, deletedAt: Date | null | undefined): string {
  if (!name) return '';
  return deletedAt ? `${name} (deleted)` : name;
}

// ---------------------------------------------------------------- audit

/**
 * The audit view's detail: an ALLOW-LIST of fields per action, never the raw
 * JSON. A cash confirmation's payment reference is not shown; nothing nested
 * passes except a reprint's issuedBy username.
 */
const AUDIT_FIELDS: Record<string, string[]> = {
  CATEGORY_CREATED: ['code', 'name', 'priceKobo'],
  CATEGORY_UPDATED: ['code', 'name', 'isActive'],
  CATEGORY_PRICE_CHANGED: ['code', 'priceKobo'],
  SETTINGS_CHANGED: ['displayName', 'paymentWindowMinutes', 'transferWindowMinutes', 'receiptOrgName', 'receiptContactLine', 'passMinAmountKobo', 'toutBatchSize', 'toutWarnLeft', 'toutIncludePassCash'],
  GATE_CREATED: ['code', 'name', 'direction'],
  GATE_UPDATED: ['code', 'name', 'isActive'],
  USER_CREATED: ['username', 'role', 'gateCode'],
  USER_UPDATED: ['username', 'name', 'role', 'gateCode', 'isActive'],
  USER_DELETED: ['username', 'role'],
  USER_PASSWORD_RESET: ['username'],
  TICKET_REPRINTED: ['ticketNumber', 'issuedBy'],
  PAYMENT_CASH_CONFIRMED: ['ticketNumber', 'amountKobo'],
  PAYMENT_CANCELLED: ['ticketNumber', 'forced'],
  // Hardening H1: never the typed username, the password or the address (none is stored).
  LOGIN_THROTTLED: ['scope', 'failures', 'windowMinutes', 'blockedSeconds'],
  // TRANSFER-1: the reference is what the admin finds in the Monnify dashboard.
  PAYMENT_ATTENTION_HANDLED: ['reference', 'reason', 'note'],
  // PASS-1: never a token, a phone number, an email or a file's bytes.
  CUSTOMER_CATEGORY_CREATED: ['code', 'name', 'allowedMonths', 'receiptRequired'],
  CUSTOMER_CATEGORY_UPDATED: ['code', 'name', 'allowedMonths', 'receiptRequired', 'isActive'],
  PASS_RECEIPT_UPLOADED: ['contentType', 'sizeBytes'],
  PASS_RECEIPT_VIEWED: ['plate'],
  PASS_CREATED: ['plate', 'holderName', 'customerCategory', 'months', 'amountKobo'],
  PASS_AMOUNT_SET: ['plate', 'periodSeq', 'amountKobo'],
  PASS_RENEWAL_OPENED: ['plate', 'periodSeq', 'months', 'amountKobo'],
  PASS_CASH_CONFIRMED: ['plate', 'periodSeq', 'amountKobo', 'startDate', 'endDate'],
  PASS_STICKER_PRINTED: ['plate', 'printCount'],
  PASS_CANCELLED: ['plate', 'reason'],
  PASS_VISIT_CLOSED: ['reason'],
  // PASS-2: never the link's token (only its hash is stored, and not shown).
  PASS_LINK_SENT: ['plate', 'periodSeq', 'amountKobo', 'expiresAt', 'replaced'],
  PASS_LINK_REVOKED: ['plate', 'periodSeq', 'reason', 'note'],
  PASS_ONLINE_PAID: ['plate', 'periodSeq', 'amountKobo', 'method', 'reference', 'startDate', 'endDate'],
  // PASS-2b: never the address, the subject or the body.
  PASS_RECEIPT_EMAIL_RESENT: ['plate', 'periodSeq'],
  // PASS-2c: never the link's token, the pay address or the checkout address.
  PASS_DESK_PAY_OPENED: ['plate', 'periodSeq', 'amountKobo', 'provider', 'expiresAt', 'replaced', 'device'],
  PASS_DESK_PAY_STOPPED: ['plate', 'periodSeq', 'reference', 'provider', 'gatewayAnswer', 'device', 'note'],
  PASS_PAYMENT_CHECK_ASKED: ['plate', 'periodSeq', 'reference', 'device'],
  // The test email's address (our own domain, or one the server administrator allowed): admins only.
  MAIL_TEST_SENT: ['to', 'result', 'device'],
  // TOUT-1: a batch by its number (never an id); the snapshot is a count and kobo.
  TOUT_BATCH_STARTED: ['seq', 'size', 'includePassCash'],
  TOUT_BATCH_SIZE_CHANGED: ['seq', 'size'],
  TOUT_HANDED_OVER: ['seq', 'count', 'kobo'],
  TOUT_HANDED_OVER_UNDONE: ['seq', 'reason', 'count', 'kobo'],
  // TERM-1: a terminal by its Paystack id; never a key, the offline reference or the customer code.
  PAYMENT_TERMINAL_RESENT: ['ticketNumber', 'reference', 'terminalId'],
  GATE_TERMINAL_CHANGED: ['code', 'terminalId', 'terminalName'],
  TERMINAL_SETTINGS_CHANGED: ['terminalPaymentsEnabled', 'customerCodeChanged'],
};

export const AUDIT_ACTIONS = Object.keys(AUDIT_FIELDS);

type Scalar = string | number | boolean | null;
export interface AuditField {
  field: string;
  value?: Scalar;
  from?: Scalar;
  to?: Scalar;
}

const MAX_TEXT = 200;

function scalar(v: unknown): Scalar | undefined {
  if (v === null) return null;
  if (typeof v === 'string') return v.length > MAX_TEXT ? `${v.slice(0, MAX_TEXT - 1)}…` : v;
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  return undefined;
}

export function auditDetail(action: string, detail: unknown): AuditField[] {
  const fields = AUDIT_FIELDS[action];
  if (!fields || !detail || typeof detail !== 'object' || Array.isArray(detail)) return [];
  const d = detail as Record<string, unknown>;
  const out: AuditField[] = [];
  for (const field of fields) {
    if (!(field in d)) continue;
    const raw = d[field];
    if (field === 'issuedBy' && raw && typeof raw === 'object') {
      const u = scalar((raw as Record<string, unknown>).username);
      if (typeof u === 'string') out.push({ field, value: u });
      continue;
    }
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && 'from' in raw && 'to' in raw) {
      const from = scalar((raw as Record<string, unknown>).from);
      const to = scalar((raw as Record<string, unknown>).to);
      if (from !== undefined && to !== undefined) out.push({ field, from, to });
      continue;
    }
    const v = scalar(raw);
    if (v !== undefined) out.push({ field, value: v });
  }
  return out;
}
