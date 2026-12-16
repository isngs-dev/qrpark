import Link from 'next/link';
import { api } from '@/lib/api';
import { lagosTime, naira } from '@/lib/config-types';
import { readSession } from '@/lib/session';
import {
  boxes, dayHref, heroLine, lagosClock, MOVING_NOTE, signed, slotCell, stripTitle, sumLine, usedSub, weekdayLabel,
  type BoxState, type ToutDaySheet, type ToutStrip,
} from '@/lib/tout-types';
import { BackLink } from '../../../back-link';
import { Refused } from '../../../report-frame';
import { Block, Empty, TableWrap, Td, Th, Tr } from '../../../ui';
import { PrintButton } from './print-button';

export const metadata = { title: 'Cash (Tout) day sheet · QR Parking Admin' };

/**
 * TOUT-3: one Lagos day of Tout's slots. The slots are one pool, used oldest first; the backend
 * ranks the counted cash tickets and gives each its box (derived, never stored). This page only
 * draws the backend's numbers: the boxes are its three counts per batch. Ticket number, vehicle
 * type and booth operator only: no plate, id, reference or token. Reached from a row of the
 * day-wise table on /tout; the arrows go to the day before and after.
 */
export default async function ToutDayPage({ params }: { params: Promise<{ date: string }> }) {
  const { date } = await params;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return <Refused message="date is a date, YYYY-MM-DD." />;
  const [res, session] = await Promise.all([api<ToutDaySheet>(`/admin/tout/day?date=${date}`), readSession()]);
  if (!res.ok) return <Refused message={res.message} />;
  const d = res.data;
  const f = d.figures;
  const newestFirst = [...d.tickets].reverse();

  return (
    <>
      <div className="print:hidden">
        <BackLink fallback="/tout" label="Cash (Tout)" />
        <div className="mb-4 flex flex-wrap items-baseline justify-between gap-2">
          <h1 className="font-display text-[21px] font-bold text-ink">Cash (Tout) · day sheet</h1>
          <p className="text-[12.5px] text-ink-soft">All times are Lagos time</p>
        </div>

        <nav aria-label="Day" className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-card border border-line bg-surface px-3 py-2">
          <DayArrow to={d.prev} dir="prev" />
          <p className="font-display text-[16px] font-bold text-ink">
            {weekdayLabel(d.date)}
            {d.today ? <span className="ml-1.5 text-sm font-medium text-ink-soft">· today</span> : null}
          </p>
          <DayArrow to={d.next} dir="next" />
        </nav>

        {d.warning ? (
          <div role="status" className={`mb-4 rounded-[9px] px-4 py-3 text-sm font-medium ${d.warning.level === 'used-up' ? 'bg-bad-wash text-bad' : 'bg-pending-wash text-pending'}`}>
            {d.warning.text}
          </div>
        ) : null}

        {!f ? (
          <Block>
            <Empty>
              {d.firstDay === null ? (
                <>No slots from Tout yet. When Tout gives the first slots, record them on <Link href="/tout" className="underline">Cash (Tout)</Link>: booth cash tickets are counted from that moment; earlier cash is not counted.</>
              ) : (
                <>{d.message} <Link href={dayHref(d.firstDay)} className="underline">Open {weekdayLabel(d.firstDay)}</Link>.</>
              )}
            </Empty>
          </Block>
        ) : (
          <>
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
              <p className={`font-display text-[22px] leading-tight font-extrabold ${f.carriesOver < 0 ? 'text-bad' : 'text-ink'}`}>{heroLine(f, d.today)}</p>
              <PrintButton />
            </div>

            <div className="mb-6 grid grid-cols-2 gap-3 md:grid-cols-4">
              <Figure label="Carried in" value={String(f.carriedIn)} sub={d.prev ? 'from the day before' : 'the first day'} />
              <Figure label="Received" value={signed(f.received, '+')} sub={receivedSub(d.batches)} />
              <Figure label={d.today ? 'Used today' : 'Used'} value={signed(f.used, '−')} sub={usedSub(f.used, f.usedKobo)} />
              <Figure label={d.today ? 'Carries to tomorrow' : 'Carried over'} value={String(f.carriesOver)} sub={sumLine(f)} strong />
            </div>

            <Block title="Slots" aside={<Legend />} description="One pool, used oldest first: each booth cash ticket takes the oldest free slot. A batch fills before the next one starts.">
              {d.batches.length === 0 && d.over === 0 ? (
                <Empty>Every slot was used before this day.</Empty>
              ) : (
                <div className="space-y-4 rounded-card border border-line bg-surface p-3 sm:p-4">
                  {d.batches.map((s) => (
                    <StripView key={s.seq} s={s} />
                  ))}
                  {d.over > 0 ? (
                    <div>
                      <p className="mb-1.5 text-xs font-semibold text-bad">Over: {d.over} cash {d.over === 1 ? 'ticket' : 'tickets'} with no slot at the end of the day</p>
                      <ol className="grid grid-cols-10 gap-1 sm:[grid-template-columns:repeat(25,minmax(0,1fr))]">
                        {Array.from({ length: d.over }, (_, i) => (
                          <li key={i} aria-label="over: no slot" className="flex aspect-square items-center justify-center rounded-[4px] bg-bad text-[10px] font-semibold text-white">over</li>
                        ))}
                      </ol>
                    </div>
                  ) : null}
                </div>
              )}
            </Block>

            <Block
              title={d.today ? "Today's cash tickets" : 'Cash tickets of the day'}
              aside={`${d.tickets.length} · newest first`}
              description={d.today ? MOVING_NOTE : 'Booth cash for tickets only (pass cash is never counted for Tout).'}
            >
              {d.tickets.length === 0 ? (
                <Empty>No cash tickets on this day.</Empty>
              ) : (
                <>
                  <div className="hidden md:block">
                    <TableWrap>
                      <thead>
                        <tr><Th>Slot</Th><Th>Time</Th><Th>Ticket</Th><Th>Vehicle</Th><Th>Booth operator</Th><Th align="right">Cash</Th></tr>
                      </thead>
                      <tbody>
                        {newestFirst.map((t) => (
                          <Tr key={`${t.ticketNumber}`}>
                            <Td variant="mono"><span className={t.slot === null ? 'font-semibold text-bad' : t.overAtTheTime ? 'text-bad' : ''}>{slotCell(t)}</span></Td>
                            <Td variant="mono">{lagosClock(t.at)}</Td>
                            <Td variant="mono">{t.ticketNumber}</Td>
                            <Td>{t.vehicle}</Td>
                            <Td>{t.operator}</Td>
                            <Td variant="amount">{naira(t.kobo)}</Td>
                          </Tr>
                        ))}
                        <Tr><Td /><Td /><Td /><Td /><Td><strong>Total</strong></Td><Td variant="amount"><strong>{naira(f.usedKobo)}</strong></Td></Tr>
                      </tbody>
                    </TableWrap>
                  </div>
                  <ul className="space-y-2 md:hidden">
                    {newestFirst.map((t) => (
                      <li key={t.ticketNumber} className="rounded-card border border-line bg-surface px-3 py-2.5">
                        <div className="flex items-baseline justify-between gap-2">
                          <span className={`font-mono text-sm font-semibold ${t.slot === null || t.overAtTheTime ? 'text-bad' : 'text-ink'}`}>{slotCell(t)}</span>
                          <span className="font-mono text-sm text-ink-soft">{lagosClock(t.at)}</span>
                          <span className="num font-mono text-sm font-semibold text-ink">{naira(t.kobo)}</span>
                        </div>
                        <p className="mt-1 text-sm text-ink"><span className="font-mono">{t.ticketNumber}</span> · {t.vehicle}</p>
                        <p className="text-xs text-ink-soft">{t.operator}</p>
                      </li>
                    ))}
                    <li className="px-1 text-sm font-semibold text-ink">Total: {usedSub(f.used, f.usedKobo)}</li>
                  </ul>
                </>
              )}
            </Block>
          </>
        )}
      </div>

      {f ? <DaySheet d={d} printedBy={session.user?.name ?? session.user?.username ?? ''} /> : null}
    </>
  );
}

function DayArrow({ to, dir }: { to: string | null; dir: 'prev' | 'next' }) {
  const text = dir === 'prev' ? '← Day before' : 'Day after →';
  if (!to) return <span aria-disabled="true" className="min-w-[110px] px-2 py-1 text-sm text-ink-soft/50">{text}</span>;
  return (
    <Link href={dayHref(to)} className={`min-w-[110px] rounded-md px-2 py-1 text-sm font-medium text-accent hover:bg-accent-wash ${dir === 'next' ? 'text-right' : ''}`} aria-label={`${dir === 'prev' ? 'Day before' : 'Day after'}: ${weekdayLabel(to)}`}>
      {text}
    </Link>
  );
}

function Figure({ label, value, sub, strong }: { label: string; value: string; sub: string; strong?: boolean }) {
  return (
    <div className={`rounded-card border px-3 py-3 sm:px-4 ${strong ? 'border-accent bg-accent-wash' : 'border-line bg-surface'}`}>
      <p className="text-[11px] font-semibold tracking-[0.06em] text-ink-soft uppercase">{label}</p>
      <p className="num mt-1 font-display text-[24px] leading-tight font-extrabold text-ink">{value}</p>
      <p className="mt-1 text-xs text-ink-soft">{sub}</p>
    </div>
  );
}

function receivedSub(batches: ToutStrip[]): string {
  const given = batches.filter((b) => b.receivedThisDay);
  if (given.length === 0) return 'no new batch';
  return given.map((b) => `batch ${b.seq} at ${lagosClock(b.startedAt)}`).join(', ');
}

const BOX: Record<BoxState, string> = {
  before: 'bg-accent-wash text-accent',
  day: 'bg-accent text-white',
  free: 'border border-line bg-surface text-ink-soft',
};
const BOX_WORD: Record<BoxState, string> = { before: 'used before this day', day: 'used this day', free: 'free' };

function StripView({ s }: { s: ToutStrip }) {
  return (
    <div>
      <p className="mb-1.5 text-xs text-ink-soft">
        <span className="font-semibold text-ink">{stripTitle(s, lagosTime(s.startedAt))}</span>
        {' · '}
        {s.usedBefore} used before · {s.usedThisDay} this day · {s.free} free
      </p>
      <ol className="grid grid-cols-10 gap-1 sm:[grid-template-columns:repeat(25,minmax(0,1fr))]">
        {boxes(s).map((b) => (
          <li key={b.n} aria-label={`slot ${s.seq}·${b.n}: ${BOX_WORD[b.state]}`} className={`flex aspect-square items-center justify-center rounded-[4px] font-mono text-[10px] ${BOX[b.state]}`}>
            {b.n}
          </li>
        ))}
      </ol>
    </div>
  );
}

function Legend() {
  return (
    <span className="inline-flex flex-wrap gap-x-3 gap-y-1">
      <span><span className="mr-1 inline-block size-2.5 rounded-[2px] bg-accent align-middle" />this day</span>
      <span><span className="mr-1 inline-block size-2.5 rounded-[2px] bg-accent-wash align-middle" />before</span>
      <span><span className="mr-1 inline-block size-2.5 rounded-[2px] border border-line align-middle" />free</span>
      <span><span className="mr-1 inline-block size-2.5 rounded-[2px] bg-bad align-middle" />over</span>
    </span>
  );
}

/** The printed day sheet (A4): drawn only on paper. Oldest first, with signature lines. */
function DaySheet({ d, printedBy }: { d: ToutDaySheet; printedBy: string }) {
  const f = d.figures!;
  return (
    <section className="tout-sheet hidden print:block">
      <h1 className="text-[15pt] font-bold">Cash (Tout) day sheet · {weekdayLabel(d.date)} (Lagos)</h1>
      <p className="mt-1 text-[10pt]">
        Carried in {f.carriedIn} · Received {f.received}
        {d.batches.some((b) => b.receivedThisDay) ? ` (${receivedSub(d.batches)})` : ''} · Used {f.used} ({naira(f.usedKobo)}) ·{' '}
        {d.today ? 'Carries to tomorrow' : 'Carried over'} {f.carriesOver}
        {d.today ? ' · so far' : ''}
      </p>
      <table className="mt-3 w-full border-collapse text-[9.5pt]">
        <thead>
          <tr className="border-b border-black text-left">
            <th className="py-1 pr-2">Slot</th><th className="py-1 pr-2">Time</th><th className="py-1 pr-2">Ticket</th><th className="py-1 pr-2">Vehicle</th><th className="py-1 pr-2">Booth operator</th><th className="py-1 text-right">Cash</th>
          </tr>
        </thead>
        <tbody>
          {d.tickets.map((t) => (
            <tr key={t.ticketNumber} className="border-b border-gray-300">
              <td className="py-0.5 pr-2 font-mono">{slotCell(t)}</td>
              <td className="py-0.5 pr-2 font-mono">{lagosClock(t.at)}</td>
              <td className="py-0.5 pr-2 font-mono">{t.ticketNumber}</td>
              <td className="py-0.5 pr-2">{t.vehicle}</td>
              <td className="py-0.5 pr-2">{t.operator}</td>
              <td className="py-0.5 text-right font-mono">{naira(t.kobo)}</td>
            </tr>
          ))}
          {d.tickets.length === 0 ? <tr><td colSpan={6} className="py-1">No cash tickets on this day.</td></tr> : null}
        </tbody>
        <tfoot>
          <tr className="border-t border-black font-bold">
            <td colSpan={5} className="py-1">Total: {usedSub(f.used, f.usedKobo)}</td>
            <td className="py-1 text-right font-mono">{naira(f.usedKobo)}</td>
          </tr>
        </tfoot>
      </table>
      <p className="mt-2 text-[8.5pt]">
        Numbers as at {lagosTime(d.asOf)}{printedBy ? `, printed by ${printedBy}` : ''}. Pass cash is never counted for Tout.
        {d.today ? ' The day is not over: these are the numbers so far.' : ''}
      </p>
      <div className="mt-10 grid grid-cols-2 gap-10 text-[10pt]">
        <p className="border-t border-black pt-1">Office: name, signature, date</p>
        <p className="border-t border-black pt-1">Tout: name, signature, date</p>
      </div>
    </section>
  );
}
