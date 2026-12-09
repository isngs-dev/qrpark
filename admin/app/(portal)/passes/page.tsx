import Link from 'next/link';
import { getPasses } from '@/lib/passes';
import { PASS_FILTERS, PASS_STATE_LABELS, PASS_STATE_TONES, passFilter } from '@/lib/passes-types';
import { dayLabel } from '@/lib/reports-types';
import { Refused } from '../report-frame';
import { Empty, Pill, TableWrap, Td, Th, Tr } from '../ui';

export const metadata = { title: 'Passes · QR Parking Admin' };

/**
 * PASS-1: the pass holders. Written new. A search by name, plate (typed any
 * way) or phone, and the filters of the plan; newest first, as the backend
 * lists them. The list shows no phone or email: those are on the pass page.
 */
export default async function PassesPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const input = await searchParams;
  const state = passFilter(input.state);
  const q = typeof input.q === 'string' ? input.q.slice(0, 60) : '';
  const result = await getPasses(state, q);
  if (!result.ok) return <Refused message={result.message} />;
  const rows = result.data;
  const href = (s: string) => {
    const p = new URLSearchParams();
    if (s !== 'all') p.set('state', s);
    if (q) p.set('q', q);
    const query = p.toString();
    return query ? `/passes?${query}` : '/passes';
  };

  return (
    <>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-display text-[21px] font-bold text-ink">Passes</h1>
          <p className="text-[12.5px] text-ink-soft">Pass holders with a QR sticker. Dates are Lagos dates.</p>
        </div>
        <Link href="/passes/new" className="rounded-md bg-ink px-3.5 py-2 text-sm font-medium text-paper">
          New pass
        </Link>
      </div>

      <form method="get" className="mb-3 flex flex-wrap items-end gap-2">
        {state !== 'all' ? <input type="hidden" name="state" value={state} /> : null}
        <div>
          <label htmlFor="q" className="block text-xs font-medium text-ink-soft">Name, plate or phone</label>
          <input id="q" name="q" defaultValue={q} placeholder="e.g. ABC 123" className="mt-1 w-64 rounded-md border border-line bg-surface px-3 py-1.5 text-sm" />
        </div>
        <button type="submit" className="rounded-md border border-line px-3 py-1.5 text-sm text-ink">Search</button>
        {q ? <Link href={state === 'all' ? '/passes' : `/passes?state=${state}`} className="px-2 py-1.5 text-sm text-ink-soft underline">Clear</Link> : null}
      </form>

      <div className="mb-4 flex flex-wrap gap-2">
        {PASS_FILTERS.map((f) =>
          f.value === state ? (
            <span key={f.value} className="rounded-full bg-ink px-3 py-1 text-xs font-semibold text-paper">{f.label}</span>
          ) : (
            <Link key={f.value} href={href(f.value)} className="rounded-full border border-line px-3 py-1 text-xs text-ink">{f.label}</Link>
          ),
        )}
      </div>

      {rows.length === 0 ? (
        <Empty>{q || state !== 'all' ? 'No pass matches.' : 'No pass yet. Use New pass to create the first one.'}</Empty>
      ) : (
        <TableWrap>
          <thead>
            <tr><Th>Name</Th><Th>Plate</Th><Th>Customer category</Th><Th>Vehicle</Th><Th>Valid until</Th><Th>State</Th><Th>Sticker</Th></tr>
          </thead>
          <tbody>
            {rows.map((p) => (
              <Tr key={p.id}>
                <Td><Link href={`/passes/${p.id}`} className="font-medium text-accent underline-offset-2 hover:underline">{p.holderName}</Link></Td>
                <Td variant="mono">{p.plate}</Td>
                <Td>{p.customerCategory.name}</Td>
                <Td>{p.vehicleCategory.name}</Td>
                <Td>{p.validUntil ? dayLabel(p.validUntil) : '—'}</Td>
                <Td><Pill tone={PASS_STATE_TONES[p.state]}>{PASS_STATE_LABELS[p.state]}</Pill></Td>
                <Td>{p.sticker === null ? <span className="text-ink-soft">not yet (unpaid)</span> : p.sticker.printed ? `printed (${p.sticker.printCount})` : <span className="font-medium text-pending">to print</span>}</Td>
              </Tr>
            ))}
          </tbody>
        </TableWrap>
      )}
      <p className="mt-3 text-xs text-ink-soft">{rows.length === 1000 ? 'Showing the newest 1000. Search to narrow the list.' : `${rows.length} shown.`}</p>
    </>
  );
}
