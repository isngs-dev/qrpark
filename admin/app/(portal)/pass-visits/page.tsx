import Link from 'next/link';
import { lagosTime } from '@/lib/config-types';
import { getPassVisits } from '@/lib/passes';
import { VISIT_TABS, flagLabel, visitState, type VisitRow } from '@/lib/pass-visits-types';
import { dayLabel, pageLinks, rangeLabel } from '@/lib/reports-types';
import { Pager } from '../pager';
import { RangeChips, Refused } from '../report-frame';
import { Empty, Pill, TableWrap, Td, Th } from '../ui';
import { CloseVisitForm } from './close-visit-form';

export const metadata = { title: 'Pass visits · QR Parking Admin' };

/**
 * PASS-3: pass visits. Written new. Read-only, except "Close this visit".
 * Inside now: every car inside, oldest first; any that entered on an earlier
 * Lagos day (the backend says which) is highlighted, and counted at the top.
 * Closed and Flagged: by the Lagos day of the exit, the last 7 days unless a
 * range is chosen (the backend's default). No phone, email or receipt here.
 */
export default async function PassVisitsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const input = await searchParams;
  const state = visitState(input.state);
  const q = typeof input.q === 'string' ? input.q.slice(0, 60) : '';
  const result = await getPassVisits(state, input);
  if (!result.ok) return <Refused message={result.message} />;
  const v = result.data;
  const tabHref = (s: string) => {
    const p = new URLSearchParams();
    if (s !== 'inside') p.set('state', s);
    if (q) p.set('q', q);
    const query = p.toString();
    return query ? `/pass-visits?${query}` : '/pass-visits';
  };
  const links = pageLinks('/pass-visits', input, v);

  return (
    <>
      <div className="mb-4">
        <h1 className="font-display text-[21px] font-bold text-ink">Pass visits</h1>
        <p className="text-[12.5px] text-ink-soft">
          Pass holders scanned in and out at the gates. Times are Lagos time. Nothing here changes a pass or a payment; the only action is closing a
          visit left open.
        </p>
      </div>

      <div className="mb-4 flex flex-wrap items-stretch gap-3" data-testid="visit-counts">
        <div className="rounded-card border border-line bg-surface px-4 py-3">
          <p className="text-xs font-medium text-ink-soft">Inside now</p>
          <p className="num font-display text-2xl font-bold text-ink">{v.counts.insideNow}</p>
        </div>
        <div
          className={`rounded-card border px-4 py-3 ${v.counts.insideFromEarlierDay > 0 ? 'border-pending bg-pending-wash' : 'border-line bg-surface'}`}
        >
          <p className={`text-xs font-medium ${v.counts.insideFromEarlierDay > 0 ? 'text-pending' : 'text-ink-soft'}`}>Inside since an earlier day</p>
          <p className={`num font-display text-2xl font-bold ${v.counts.insideFromEarlierDay > 0 ? 'text-pending' : 'text-ink'}`}>
            {v.counts.insideFromEarlierDay}
          </p>
        </div>
        {v.counts.insideFromEarlierDay > 0 ? (
          <p className="max-w-md self-center text-sm text-ink-soft">
            A car shown inside since an earlier day probably left without an exit scan. Check, then close the visit with a reason.
          </p>
        ) : null}
      </div>

      <div className="mb-3 flex flex-wrap gap-2">
        {VISIT_TABS.map((t) =>
          t.value === state ? (
            <span key={t.value} className="rounded-full bg-ink px-3 py-1 text-xs font-semibold text-paper">{t.label}</span>
          ) : (
            <Link key={t.value} href={tabHref(t.value)} className="rounded-full border border-line px-3 py-1 text-xs text-ink">{t.label}</Link>
          ),
        )}
      </div>

      {v.range ? (
        <>
          <p className="mb-2 text-sm text-ink-soft">
            Exits from {rangeLabel(v.range)} · all times are Lagos time
          </p>
          <RangeChips path="/pass-visits" input={input} range={v.range} today={v.today} />
        </>
      ) : null}

      <form method="get" id="range" className="mb-4 flex flex-wrap items-end gap-2">
        {state !== 'inside' ? <input type="hidden" name="state" value={state} /> : null}
        {v.range ? (
          <>
            <div>
              <label htmlFor="from" className="block text-xs font-medium text-ink-soft">From</label>
              <input id="from" name="from" type="date" defaultValue={v.range.from} className="mt-1 rounded-md border border-line bg-surface px-3 py-1.5 text-sm" />
            </div>
            <div>
              <label htmlFor="to" className="block text-xs font-medium text-ink-soft">To</label>
              <input id="to" name="to" type="date" defaultValue={v.range.to} className="mt-1 rounded-md border border-line bg-surface px-3 py-1.5 text-sm" />
            </div>
          </>
        ) : null}
        <div>
          <label htmlFor="q" className="block text-xs font-medium text-ink-soft">Name or plate</label>
          <input id="q" name="q" defaultValue={q} placeholder="e.g. ABC 123" className="mt-1 w-56 rounded-md border border-line bg-surface px-3 py-1.5 text-sm" />
        </div>
        <button type="submit" className="rounded-md border border-line px-3 py-1.5 text-sm text-ink">Show</button>
      </form>

      {v.rows.length === 0 ? (
        <Empty>{state === 'inside' ? 'No pass holder is inside now.' : state === 'flagged' ? 'No flagged exit in this range.' : 'No visit closed in this range.'}</Empty>
      ) : state === 'inside' ? (
        <InsideTable rows={v.rows} />
      ) : (
        <ClosedTable rows={v.rows} />
      )}
      {v.total > v.pageSize ? <Pager links={links} noun="visits" /> : <p className="mt-3 text-xs text-ink-soft">{v.total} shown. Today is {dayLabel(v.today)} (Lagos).</p>}
    </>
  );
}

function Holder({ row }: { row: VisitRow }) {
  return (
    <>
      <Link href={`/passes/${row.pass.id}`} className="font-medium text-accent underline-offset-2 hover:underline">{row.pass.holderName}</Link>
      <span className="ml-2 text-xs text-ink-soft">{row.pass.customerCategory.name}</span>
    </>
  );
}

function InsideTable({ rows }: { rows: VisitRow[] }) {
  return (
    <TableWrap>
      <thead>
        <tr><Th>Name</Th><Th>Plate</Th><Th>Inside since</Th><Th>Entry gate</Th><Th>Let in by</Th><Th>Action</Th></tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr
            key={r.id}
            data-earlier-day={r.fromEarlierDay ? 'yes' : undefined}
            className={r.fromEarlierDay ? 'bg-pending-wash align-top' : 'align-top hover:bg-line-soft'}
          >
            <Td><Holder row={r} /></Td>
            <Td variant="mono">{r.pass.plate}</Td>
            <Td>
              {lagosTime(r.entry?.at)}
              {r.fromEarlierDay ? <span className="ml-2"><Pill tone="pending">Earlier day: exit not scanned?</Pill></span> : null}
            </Td>
            <Td>{r.entry?.gate.name ?? '—'}</Td>
            <Td>{r.entry?.operator?.name ?? '—'}</Td>
            <Td><CloseVisitForm visitId={r.id} passId={r.pass.id} compact /></Td>
          </tr>
        ))}
      </tbody>
    </TableWrap>
  );
}

function ClosedTable({ rows }: { rows: VisitRow[] }) {
  return (
    <TableWrap>
      <thead>
        <tr><Th>Name</Th><Th>Plate</Th><Th>Entered</Th><Th>Left</Th><Th>How it closed</Th><Th>Flag</Th></tr>
      </thead>
      <tbody>
        {rows.map((r) => {
          const flag = flagLabel(r);
          const leftAt = r.exit?.at ?? r.closedByAdmin?.at ?? null;
          return (
            <tr key={r.id} className="align-top hover:bg-line-soft">
              <Td><Holder row={r} /></Td>
              <Td variant="mono">{r.pass.plate}</Td>
              <Td>
                {r.entry ? (
                  <>{lagosTime(r.entry.at)}<span className="block text-xs text-ink-soft">{r.entry.gate.name}</span></>
                ) : <span className="text-ink-soft">no entry recorded</span>}
              </Td>
              <Td>{lagosTime(leftAt)}</Td>
              <Td>
                <span className="block min-w-48 max-w-72 whitespace-normal">
                  {r.closedByAdmin ? (
                    <>Closed by {r.closedByAdmin.by?.name ?? 'an admin'}: {r.closedByAdmin.reason}</>
                  ) : r.exit ? (
                    <>Exit scan at {r.exit.gate.name}{r.exit.operator ? ` by ${r.exit.operator.name}` : ''}</>
                  ) : '—'}
                  {r.duplicateOf ? <span className="block text-xs text-ink-soft">first exit recorded {lagosTime(r.duplicateOf.exitedAt)}</span> : null}
                </span>
              </Td>
              <Td>{flag ? <span className="flex max-w-56 flex-col items-start gap-1">{flag.split(' · ').map((f) => <Pill key={f} tone="pending">{f}</Pill>)}</span> : <span className="text-ink-soft">—</span>}</Td>
            </tr>
          );
        })}
      </tbody>
    </TableWrap>
  );
}
