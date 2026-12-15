/**
 * PASS-1: the pass shapes as the backend answers them (docs/api.md, "Admin:
 * passes"), and display helpers that touch no server (pure). Written new.
 *
 * Amounts are integer kobo exactly as the backend returns them; nothing here
 * computes one. Dates are Lagos calendar dates ("YYYY-MM-DD") set by the
 * database. The pass view has no field for a QR token: the token exists in
 * the portal only inside the sticker print page, briefly (lib/passes-actions.ts).
 */

import type { InsideNow, VisitRow } from './pass-visits-types';

export type PassState = 'UNPAID' | 'ACTIVE' | 'EXPIRED' | 'CANCELLED';

export interface CustomerCategory {
  id: string;
  code: string;
  name: string;
  allowedMonths: number[];
  receiptRequired: boolean;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PassPeriod {
  id: string;
  seq: number;
  months: number;
  amountKobo: number;
  status: 'UNPAID' | 'PAID' | 'IMPORTED';
  startDate: string | null;
  endDate: string | null;
  createdAt: string;
  createdBy: string;
  paid: { method: string; paidAt: string; by: string } | null;
}

export interface PassView {
  id: string;
  holderName: string;
  phone: string;
  email: string | null;
  plate: string;
  vehicleCategory: { id: string; code: string; name: string };
  customerCategory: { id: string; code: string; name: string };
  allowedMonths: number[];
  hasReceipt: boolean;
  state: PassState;
  /** The Lagos date on the database clock. */
  today: string;
  validUntil: string | null;
  sticker: { printed: boolean; printCount: number; firstPrintedAt: string | null } | null;
  awaitingPayment: {
    periodId: string;
    seq: number;
    months: number;
    amountKobo: number;
    /** PASS-2 (Q2): frozen while a link is live (an expired one too, until revoked) or once any payment exists. */
    amountFrozen: boolean;
    linkLive: boolean;
    paymentPending: boolean;
    /**
     * PASS-2c: the online payment in progress for this period (only on the
     * pass page's answer): its gateway, when it started, and whether its link
     * was shown at the desk or emailed. Never its token or reference.
     */
    online?: OnlinePayment | null;
  } | null;
  /** PASS-2c: whether "Pay by card or bank transfer now" can work here, and why not (only on the pass page's answer). */
  deskPay?: DeskPay | null;
  /** PASS-2: the latest payment link of the period waiting for payment (only on the pass page's answer). */
  payLink?: PayLink | null;
  /** PASS-2b: the latest link email and receipt email of the pass. */
  emails?: PassEmails;
  /** PASS-2b: this server's MAIL_DELIVERY. */
  mailDelivery?: MailDelivery;
  periods: PassPeriod[];
  createdAt: string;
  createdBy: string;
  cancelled: { at: string; by: string; reason: string } | null;
  canCancel: boolean;
  /** PASS-3: the open visit, if the car is inside now (only on the pass page's answer). */
  insideNow?: InsideNow | null;
  /** PASS-3: the latest 50 visits, newest first (only on the pass page's answer). */
  visits?: VisitRow[];
}

/**
 * PASS-2: a payment link as the pass page shows it. Never the token: only its
 * hash is stored, so the backend cannot give it back.
 */
export interface PayLink {
  state: 'LIVE' | 'EXPIRED' | 'REVOKED' | 'USED';
  createdAt: string;
  createdBy: string;
  expiresAt: string;
  /** A hint only: mail scanners may open a link too. */
  openCount: number;
  firstOpenedAt: string | null;
  usedAt: string | null;
  revokedAt: string | null;
  revokedBy: string | null;
  revokedReason: 'ADMIN' | 'REPLACED' | 'EMAIL_FAILED' | 'CANCELLED' | 'CHECKOUT_STOPPED' | null;
  /** PASS-2c: EMAIL (sent to the holder) or DESK (shown as a QR at the desk, never emailed). */
  via?: 'EMAIL' | 'DESK';
  /** NO_ANSWER: no answer from the mail service within 2 minutes (the backend may have stopped before sending). */
  email: { status: EmailStatus; at: string; error: string | null } | null;
}

/**
 * PASS-2b: an email's status. SENDING, ACCEPTED, FAILED, NOT_SENT (email is
 * off on this server) and SendGrid's signed events (DELIVERED, BOUNCED,
 * DROPPED, DEFERRED) are stored; NO_ANSWER is derived (still SENDING after
 * 2 minutes for a link, 15 minutes for a receipt).
 */
export type EmailStatus = 'SENDING' | 'ACCEPTED' | 'FAILED' | 'NO_ANSWER' | 'DELIVERED' | 'BOUNCED' | 'DROPPED' | 'DEFERRED' | 'NOT_SENT';

export interface EmailInfo {
  status: EmailStatus;
  at: string;
  attempts: number;
  error: string | null;
  periodId: string | null;
  periodSeq: number | null;
}

export interface PassEmails {
  link: EmailInfo | null;
  receipt: (EmailInfo & { resendable: boolean }) | null;
  /** PASS-4: the renewal reminder of the latest paid period; null while no period has an end date. */
  reminder?: ReminderInfo | null;
}

/** PASS-4: GET /admin/passes/:id emails.reminder. */
export interface ReminderInfo {
  /** null: no reminder row for the latest period (not due yet, or the pass ended without one). */
  status: EmailStatus | null;
  at: string | null;
  error: string | null;
  /** DATE columns as the backend sends them ("2026-12-15T00:00:00.000Z"). */
  dueFrom: string;
  endDate: string;
  ended: boolean;
}

/** PASS-4: why a reminder was not sent, in plain words (never SendGrid's own text). */
export const REMINDER_REASONS: Record<string, string> = {
  'no-answer': 'SendGrid did not answer; to avoid a double email it was not tried again',
  renewed: 'the pass was renewed before it went out',
  ended: 'the pass had already ended',
  cancelled: 'the pass was cancelled',
  'no-address': 'the pass has no email address',
  'mail-off': 'email is off on this server',
  'refused-key': 'SendGrid refused our key (ask the server administrator)',
  'refused-request': "SendGrid refused the message (check the holder's email address)",
  'too-large': 'SendGrid refused the message as too large',
  'rate-limited': 'SendGrid asked us to slow down',
  'sendgrid-error': 'SendGrid could not take it',
};

/**
 * PASS-4: the reminder's own words where the shared email words suggest sending again: there is
 * no "send again" for a reminder (owner's decision 4), so a bounce points to the phone instead.
 * DROPPED ("not delivered (SendGrid dropped it)") suggests nothing and keeps the shared words.
 */
export const REMINDER_STATUS_WORDS: Partial<Record<EmailStatus, string>> = {
  BOUNCED: 'bounced: the address was refused. Check the email address and phone the holder',
};

const CALENDAR_DAY = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Lagos', day: 'numeric', month: 'short', year: 'numeric' });

/** A DATE column ("2026-12-22T00:00:00.000Z", midnight UTC = 01:00 Lagos) as its calendar day, "22 Dec 2026". */
export function calendarDate(iso: string): string {
  return CALENDAR_DAY.format(new Date(iso));
}

/**
 * PASS-4: the pass page's "Reminder:" line (plan section 6).
 *   sent on <date> · <status words> | not yet: due from <date> | none: the pass ended on <date>
 *   | not sent: <reason> | no period ends yet
 * bad: shown in red (the holder did not get it).
 */
export function reminderLine(r: ReminderInfo | null | undefined, dayOf: (iso: string) => string): { text: string; bad: boolean } {
  if (!r) return { text: 'no period ends yet (the pass is not paid)', bad: false };
  if (!r.status) {
    return r.ended
      ? { text: `none: the pass ended on ${calendarDate(r.endDate)}`, bad: false }
      : { text: `not yet: due from ${calendarDate(r.dueFrom)} (the pass ends on ${calendarDate(r.endDate)})`, bad: false };
  }
  if (r.status === 'SENDING') return { text: 'sending…', bad: false };
  if (r.status === 'FAILED' || r.status === 'NOT_SENT' || r.status === 'NO_ANSWER') {
    const reason = r.status === 'NO_ANSWER' ? REMINDER_REASONS['no-answer'] : (r.error && REMINDER_REASONS[r.error]) || 'the mail service refused it';
    const informative = r.status === 'NOT_SENT' && (r.error === 'renewed' || r.error === 'ended');
    return { text: `not sent: ${reason}`, bad: !informative };
  }
  const on = r.at ? `sent on ${dayOf(r.at)}` : 'sent';
  return { text: `${on} · ${REMINDER_STATUS_WORDS[r.status] ?? EMAIL_STATUS_LABELS[r.status]}`, bad: EMAIL_STATUS_BAD.has(r.status) };
}

export type MailDelivery = 'off' | 'sendgrid-sandbox' | 'sendgrid';

export const LINK_STATE_LABELS: Record<PayLink['state'], string> = {
  LIVE: 'Live',
  EXPIRED: 'Expired',
  REVOKED: 'Revoked',
  USED: 'Used: paid',
};

export const LINK_REVOKE_LABELS: Record<NonNullable<PayLink['revokedReason']>, string> = {
  ADMIN: 'revoked by an admin',
  REPLACED: 'replaced by a new link',
  EMAIL_FAILED: 'the email was not sent',
  CANCELLED: 'the pass was cancelled',
  CHECKOUT_STOPPED: 'the checkout was stopped',
};

export type Provider = 'PAYSTACK' | 'MONNIFY';

export interface OnlinePayment {
  provider: Provider;
  startedAt: string;
  via: 'EMAIL' | 'DESK';
  /** 45 minutes have passed since it started: the holder's checkout page has closed. */
  checkoutExpired: boolean;
}

export interface DeskPay {
  available: boolean;
  provider: Provider;
  /** Why not, in plain words (keys missing, no pay page address, amount under the gateway's minimum). */
  reason: string | null;
}

export function gatewayLabel(provider: Provider | null | undefined): string {
  return provider === 'MONNIFY' ? 'Monnify' : 'Paystack';
}

/**
 * PASS-2c: what "Pay now" answers, once. The token is here only: the page
 * holds it in memory to draw the QR and forgets it when it is left. The
 * backend keeps only its hash, so it can never be shown again.
 */
export interface DeskPayOpened {
  state: 'CHECKOUT' | 'WAIT' | 'UNAVAILABLE' | string;
  token?: string;
  payUrl?: string;
  checkoutUrl?: string | null;
  provider?: Provider;
  amountKobo?: number;
  expiresAt?: string;
  message: string;
}

/** The pay link the QR holds: the pay page with the token in its # fragment (never sent to any server by a browser). */
export function deskPayLink(payUrl: string, token: string): string {
  return `${payUrl}#${token}`;
}

/** The page refreshes itself every 5 seconds while a checkout it opened may still be paid. */
export const DESK_POLL_MS = 5_000;
/**
 * Whether the pass page should refresh itself now (read-only: a refresh only
 * reads the pass). It stops when the period is paid, when the payment ended
 * (stopped, abandoned or failed), once the backend says 45 minutes have
 * passed since it started (checkoutExpired, on the database clock: the
 * browser's clock is never used), or while the tab is hidden.
 */
export function shouldPoll(o: { paid: boolean; pending: boolean; checkoutExpired: boolean; hidden: boolean }): boolean {
  return !o.paid && o.pending && !o.checkoutExpired && !o.hidden;
}

/**
 * Whether the checkout this page opened is still live, so its QR is drawn and the page keeps
 * checking. Right after Pay now the page still has the props from before it (no checkout known):
 * that is NOT "ended". It has ended only when it is paid, or when the backend, having shown it
 * (seenOnline), no longer does.
 */
export function deskCheckoutLive(o: { paid: boolean; onlineNow: boolean; seenOnline: boolean }): boolean {
  if (o.paid) return false;
  return o.onlineNow || !o.seenOnline;
}

/** After a reload: the QR cannot be drawn again. */
export const DESK_RELOAD_TEXT =
  'The QR of this checkout cannot be shown again: its secret exists only once and is not kept anywhere. ' +
  'To show a QR to the holder: Stop this checkout, then Pay now again.';

/** "Stop this checkout" asks first, with this warning. */
export const DESK_STOP_WARNING =
  'Money may still arrive for this checkout (a bank transfer can take a while). If it does after you stop it, it is recorded as a ' +
  "duplicate and must be refunded in the gateway's dashboard. Stop it only when the holder will not pay through it.";

/** The words of the PASS-2 plan, section 7.5. */
export const EMAIL_STATUS_LABELS: Record<EmailStatus, string> = {
  SENDING: 'sending…',
  ACCEPTED: 'sent, waiting for delivery',
  DELIVERED: 'delivered',
  BOUNCED: 'bounced: the address was refused. Check the email address, then send again',
  DROPPED: 'not delivered (SendGrid dropped it)',
  DEFERRED: 'delayed by the receiving server',
  FAILED: 'not sent',
  NO_ANSWER: 'not sent: no answer from the mail service',
  NOT_SENT: 'email is off on this server',
};

/** Shown in red: the holder did not get it. */
export const EMAIL_STATUS_BAD: ReadonlySet<EmailStatus> = new Set<EmailStatus>(['FAILED', 'NO_ANSWER', 'BOUNCED', 'DROPPED']);

/** What the pass page says about this server's email (MAIL_DELIVERY). */
export const MAIL_DELIVERY_TEXT: Record<MailDelivery, string | null> = {
  off: 'Email is off on this server: payment links and receipts cannot be emailed. The server administrator turns it on.',
  'sendgrid-sandbox': "Email is in SendGrid's test mode on this server: each message is checked by SendGrid but not delivered.",
  sendgrid: null,
};

/** A list row: the view without its periods. */
export type PassRow = Omit<PassView, 'periods'>;

/**
 * What the sticker print page receives, once per print. The token lives only
 * in that page's state until the sticker is printed or the page is closed.
 */
export interface Sticker {
  token: string;
  holderName: string;
  plate: string;
  vehicleCategory: string;
  customerCategory: string;
  validUntil: string | null;
  printCount: number;
  brandLine: string;
  contactLine: string | null;
}

export const PASS_FILTERS = [
  { value: 'all', label: 'All (not cancelled)' },
  { value: 'unpaid', label: 'Unpaid' },
  { value: 'link', label: 'Link sent, unpaid' },
  { value: 'sticker', label: 'Paid, sticker not printed' },
  { value: 'active', label: 'Active' },
  { value: 'expiring', label: 'Expiring in 7 days' },
  { value: 'expired', label: 'Expired' },
  { value: 'cancelled', label: 'Cancelled' },
  // PASS-2c: "All" hides cancelled passes; this shows both. A pass is never deleted.
  { value: 'everything', label: 'Everything (cancelled too)' },
] as const;

export type PassFilter = (typeof PASS_FILTERS)[number]['value'];

/** The list to show: all unless the address names another filter. */
export function passFilter(v: string | string[] | undefined): PassFilter {
  const s = Array.isArray(v) ? v[0] : v;
  return PASS_FILTERS.some((f) => f.value === s) ? (s as PassFilter) : 'all';
}

export const PASS_STATE_LABELS: Record<PassState, string> = {
  UNPAID: 'Unpaid',
  ACTIVE: 'Active',
  EXPIRED: 'Expired',
  CANCELLED: 'Cancelled',
};

export const PASS_STATE_TONES: Record<PassState, 'good' | 'bad' | 'pending'> = {
  UNPAID: 'pending',
  ACTIVE: 'good',
  EXPIRED: 'bad',
  CANCELLED: 'bad',
};

export function monthsLabel(n: number): string {
  return n === 1 ? '1 month' : `${n} months`;
}

/** "1, 3, 6, 12" (or "1 3 6 12") as months, 1 to 24, distinct; null when it is not that. */
export function parseAllowedMonths(typed: string): number[] | null {
  const parts = typed.split(/[\s,]+/).filter(Boolean);
  if (parts.length === 0 || parts.length > 12) return null;
  const months: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,2}$/.test(p)) return null;
    const n = Number(p);
    if (n < 1 || n > 24 || months.includes(n)) return null;
    months.push(n);
  }
  return months.sort((a, b) => a - b);
}

/** The backend's limit for a receipt image (5 MB); the backend checks it again. */
export const RECEIPT_MAX_BYTES = 5_242_880;

/**
 * JPEG or PNG by the leading bytes, as the backend decides it (the backend's
 * answer is the one that counts; this only saves an upload that would fail).
 */
export function sniffReceipt(bytes: Uint8Array): 'image/jpeg' | 'image/png' | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length >= 8 && png.every((b, i) => bytes[i] === b)) return 'image/png';
  return null;
}

/** A size in bytes as "312 KB" or "4.2 MB", for the upload line. Not money. */
export function sizeLabel(bytes: number): string {
  if (bytes < 1_048_576) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1_048_576).toFixed(1)} MB`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A pass or period id as the backend issues them; anything else is never sent. */
export function isId(v: string): boolean {
  return UUID.test(v);
}
