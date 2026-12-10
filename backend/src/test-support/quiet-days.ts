import type { PrismaClient } from '@prisma/client';

/**
 * Quiet days for tests that count money or visits over a date range: each
 * caller gets a day of its own, long ago, in a window no other caller in this
 * process is given, and only after the database confirms the window holds no
 * ticket, payment or scan of the site. Not a test file itself.
 *
 * Why: two tests in one file (one site) once drew the same random day, and
 * the second counted the first one's payments (CI, PASS-3 commit). Windows are
 * handed out in order from a counter, so they never overlap within a process;
 * every test process boots a site of its own, so processes never share rows.
 *
 * The day returned is [QUIET_LEAD_DAYS] into its window: a caller may write
 * and read from day - QUIET_LEAD_DAYS to day + QUIET_TAIL_DAYS, no further.
 */
export const QUIET_WINDOW_DAYS = 70;
export const QUIET_LEAD_DAYS = 7;
export const QUIET_TAIL_DAYS = QUIET_WINDOW_DAYS - QUIET_LEAD_DAYS - 1;

const FIRST = '1995-01-02';
const LAST = '2015-12-01'; // after this: the fixed days some tests use (2020, 2024) and real dates

let next = 0;

export const plusDays = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** The window the next quietDay() call will be given (nothing is taken). */
export function nextQuietWindow(): { from: string; to: string } {
  const from = plusDays(FIRST, next * QUIET_WINDOW_DAYS);
  return { from, to: plusDays(from, QUIET_WINDOW_DAYS - 1) };
}

/**
 * Takes the next window and returns its day. Throws, never retries, when the
 * windows run out or the window is not empty for the site.
 */
export async function quietDay(prisma: PrismaClient, siteId: string): Promise<string> {
  const { from, to } = nextQuietWindow();
  next += 1;
  if (to > LAST) throw new Error(`quietDay: no quiet window left after ${LAST}`);
  const [found] = await prisma.$queryRawUnsafe<Array<{ tickets: number; payments: number; scans: number }>>(
    `WITH w AS (SELECT ($2::date)::timestamp AT TIME ZONE 'Africa/Lagos' AS lo,
                       ($3::date + 1)::timestamp AT TIME ZONE 'Africa/Lagos' AS hi)
     SELECT (SELECT count(*)::int FROM ticket, w WHERE site_id = $1::uuid AND issued_at >= w.lo AND issued_at < w.hi) AS tickets,
            (SELECT count(*)::int FROM payment, w WHERE site_id = $1::uuid
                AND ((paid_at >= w.lo AND paid_at < w.hi) OR (created_at >= w.lo AND created_at < w.hi))) AS payments,
            (SELECT count(*)::int FROM scan_event, w WHERE site_id = $1::uuid AND occurred_at >= w.lo AND occurred_at < w.hi) AS scans`,
    siteId, from, to,
  );
  if (found.tickets + found.payments + found.scans > 0) {
    throw new Error(
      `quietDay: window ${from}..${to} is not empty for this site ` +
        `(${found.tickets} tickets, ${found.payments} payments, ${found.scans} scans)`,
    );
  }
  return plusDays(from, QUIET_LEAD_DAYS);
}
