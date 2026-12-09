/**
 * PASS-3: pass visits as the backend answers them (docs/api.md, "Admin: pass
 * visits"), and helpers that touch no server (pure). Written new.
 *
 * Times are the database's, shown in Lagos time; dates are Lagos dates. The
 * portal never works out a day itself: "entered on an earlier day" is the
 * backend's `fromEarlierDay`, and the default range is the backend's `range`.
 * Nothing here holds a phone, an email, a receipt or a QR token.
 */

export type VisitState = 'inside' | 'closed' | 'flagged';

export interface VisitPlace {
  code: string;
  name: string;
}

export interface VisitPerson {
  id: string;
  name: string;
}

export interface VisitRow {
  id: string;
  pass: { id: string; holderName: string; plate: string; customerCategory: { code: string; name: string } };
  entry: { at: string; gate: VisitPlace; operator: VisitPerson | null } | null;
  exit: { at: string; gate: VisitPlace; operator: VisitPerson | null } | null;
  closedByAdmin: { at: string; by: VisitPerson | null; reason: string } | null;
  open: boolean;
  expiredAtExit: boolean;
  unmatchedExit: 'NO_OPEN_ENTRY' | 'DUPLICATE_EXIT' | null;
  duplicateOf: { visitId: string; exitedAt: string } | null;
  flagged: boolean;
  /** Open, and entered on an earlier Lagos day than today (the backend decides): a likely missed exit scan. */
  fromEarlierDay: boolean;
}

export interface VisitList {
  state: VisitState;
  today: string;
  range: { from: string; to: string } | null;
  counts: { insideNow: number; insideFromEarlierDay: number };
  total: number;
  page: number;
  pageSize: number;
  rows: VisitRow[];
}

export interface InsideNow {
  visitId: string;
  since: string;
  gate: VisitPlace;
  fromEarlierDay: boolean;
}

export const VISIT_TABS: ReadonlyArray<{ value: VisitState; label: string }> = [
  { value: 'inside', label: 'Inside now' },
  { value: 'closed', label: 'Closed' },
  { value: 'flagged', label: 'Flagged' },
];

/** The tab to show: Inside now unless the address names another. */
export function visitState(v: string | string[] | undefined): VisitState {
  const s = Array.isArray(v) ? v[0] : v;
  return VISIT_TABS.some((t) => t.value === s) ? (s as VisitState) : 'inside';
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The backend query for a tab: only the parameters it takes, and only in
 * their shape. Without from and to, Closed and Flagged get the backend's
 * default (the last 7 Lagos days); Inside now takes no range.
 */
export function visitsQuery(state: VisitState, input: Record<string, string | string[] | undefined>): string {
  const one = (k: string) => {
    const v = input[k];
    return typeof v === 'string' ? v.trim() : '';
  };
  const q = new URLSearchParams({ state });
  if (state !== 'inside') {
    const from = one('from');
    const to = one('to');
    if (DAY.test(from) && DAY.test(to)) {
      q.set('from', from);
      q.set('to', to);
    }
  }
  const term = one('q').slice(0, 60);
  if (term) q.set('q', term);
  const page = one('page');
  if (/^[1-9]\d{0,4}$/.test(page)) q.set('page', page);
  return q.toString();
}

/** Why a visit is flagged, in plain words; null when it is not. */
export function flagLabel(v: Pick<VisitRow, 'expiredAtExit' | 'unmatchedExit'>): string | null {
  const parts: string[] = [];
  if (v.unmatchedExit === 'DUPLICATE_EXIT') parts.push('Second exit scan');
  if (v.unmatchedExit === 'NO_OPEN_ENTRY') parts.push('No entry scan');
  if (v.expiredAtExit) parts.push('Expired at exit');
  return parts.length ? parts.join(' · ') : null;
}

/** The text a closing reason must have, as the backend checks it (1 to 200 characters). */
export const CLOSE_REASON_MAX = 200;
export function closeReason(typed: string): string | null {
  const t = typed.trim();
  return t.length >= 1 && t.length <= CLOSE_REASON_MAX ? t : null;
}
