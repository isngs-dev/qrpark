/**
 * PASS-3: what a gate says about a pass's dates. Pure, so the boundary cases
 * (a chain of advance renewals, a gap between periods, the end date itself)
 * are tested without a database (pass-coverage.test.ts).
 *
 * Whether a car may ENTER is decided by the database (pass_valid_on, in the
 * same statement that opens the visit); this only words the answer, from the
 * same periods and the same Lagos date (lagos_today(), the database clock).
 *
 *   validToday  a PAID or IMPORTED period covers `today`, its end date included
 *   validUntil  covered: the last day of the unbroken run of periods that
 *               covers today (a renewal starting the day after an end continues
 *               the run; a gap ends it). Not covered: the latest end date
 *               before today, or null.
 *   validFrom   not covered: the first start date after today (an imported or
 *               future period), or null.
 */

export interface PaidPeriod {
  /** YYYY-MM-DD, Lagos calendar dates. */
  startDate: string;
  endDate: string;
}

export interface Coverage {
  validToday: boolean;
  validUntil: string | null;
  validFrom: string | null;
}

/** A YYYY-MM-DD date moved by n calendar days. */
export function addDays(day: string, n: number): string {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** The calendar day after a YYYY-MM-DD date. */
export function nextDay(day: string): string {
  return addDays(day, 1);
}

export function coverage(periods: PaidPeriod[], today: string): Coverage {
  const sorted = [...periods].sort((a, b) => (a.startDate < b.startDate ? -1 : a.startDate > b.startDate ? 1 : 0));
  const covering = sorted.find((p) => p.startDate <= today && today <= p.endDate);
  if (covering) {
    let end = covering.endDate;
    // Extend while a period starts on or before the day after the run's end.
    for (let grew = true; grew; ) {
      grew = false;
      for (const p of sorted) {
        if (p.startDate <= nextDay(end) && p.endDate > end) {
          end = p.endDate;
          grew = true;
        }
      }
    }
    return { validToday: true, validUntil: end, validFrom: null };
  }
  const past = sorted.filter((p) => p.endDate < today).map((p) => p.endDate);
  const future = sorted.filter((p) => p.startDate > today).map((p) => p.startDate);
  return {
    validToday: false,
    validUntil: past.length ? past.reduce((a, b) => (b > a ? b : a)) : null,
    validFrom: future.length ? future.reduce((a, b) => (b < a ? b : a)) : null,
  };
}
