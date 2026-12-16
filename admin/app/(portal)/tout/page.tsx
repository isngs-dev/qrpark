import { randomUUID } from 'node:crypto';
import Link from 'next/link';
import { api } from '@/lib/api';
import { dayLabel } from '@/lib/reports-types';
import { lagosTime, naira } from '@/lib/config-types';
import {
  afterLine, balanceLine, cashCell, dayHref, handedOverLine, historyLine, monthLabel, toutCell, usedCell, usedLine,
  type ToutBatch, type ToutDay, type ToutMonth, type ToutOverview,
} from '@/lib/tout-types';
import { Refused } from '../report-frame';
import { Card } from '../settings/form-bits';
import { Block, Empty, Pill, TableWrap, Td, Th, Tr } from '../ui';
import { CorrectSizeForm, MarkHandedOverForm, RecordBatchForm, ToutSettingsForm, UndoHandedOverForm } from './tout-forms';

export const metadata = { title: 'Cash (Tout) · QR Parking Admin' };

/**
 * TOUT-1: Tout gives the market batches of cash slots; one booth cash payment uses one slot. This
 * page only counts (the backend reads the cash payments themselves): the cap and the warning never
 * stop, delay or refuse a cash payment, and nothing here reaches the booth. Carried over is computed
 * by the backend; every change is audited there. Batches are named by number only.
 */
export default async function ToutPage() {
  const [overview, batches, days, months] = await Promise.all([
    api<ToutOverview>('/admin/tout'),
    api<{ message: string | null; batches: ToutBatch[] }>('/admin/tout/batches'),
    api<{ message: string | null; days: ToutDay[] }>('/admin/tout/days'),
    api<{ message: string | null; year: number; months: ToutMonth[] }>('/admin/tout/months'),
  ]);
  if (!overview.ok) return <Refused message={overview.message} />;
  const o = overview.data;
  const key = randomUUID();

  return (
    <>
      <div className="mb-4 flex flex-wrap items-baseline justify-between gap-2">
        <h1 className="font-display text-[21px] font-bold text-ink">Cash (Tout)</h1>
        <p className="text-[12.5px] text-ink-soft">All dates and times are Lagos time</p>
      </div>
      <div className="mb-4 rounded-[9px] bg-accent-wash px-4 py-3 text-[12.5px] text-accent">
        One booth cash payment uses one of Tout&apos;s slots. This page only counts: a full batch never stops, delays or refuses
        a cash payment. Unused slots carry forward; slots used beyond what Tout gave show as &ldquo;over&rdquo;.
      </div>

      {o.warning ? (
        <div role="status" className={`mb-4 rounded-[9px] px-4 py-3 text-sm font-medium ${o.warning.level === 'used-up' ? 'bg-bad-wash text-bad' : 'bg-pending-wash text-pending'}`}>
          {o.warning.text}
        </div>
      ) : null}

      <div className="mb-6 grid gap-4 [grid-template-columns:repeat(auto-fit,minmax(300px,1fr))]">
        <Card title="Current batch" description="The batch Tout gave last, and how many of its slots are used.">
          {o.current && o.balance ? (
            <div className="mt-2 space-y-1.5 text-sm text-ink">
              <p className="font-display text-[22px] font-extrabold">Batch {o.current.seq}</p>
              <p>{usedLine(o.current)} · {naira(o.current.kobo)} cash</p>
              <p>Running balance: <strong>{balanceLine(o.balance.left)}</strong> ({o.balance.received} given, {o.balance.used} used since the first batch)</p>
              <p className="text-xs text-ink-soft">
                Started {lagosTime(o.current.startedAt)} by {o.current.startedBy} · pass cash {o.current.includePassCash ? 'included' : 'not included'}
              </p>
            </div>
          ) : (
            <Empty>{o.message ?? 'No batch recorded yet'}. Counting starts with the first batch you record.</Empty>
          )}
        </Card>
        <Card title="Record a new batch" description="When Tout gives a new batch of slots. Unused slots of earlier batches carry forward.">
          <div className="mt-3"><RecordBatchForm size={o.settings.batchSize} idempotencyKey={key} first={o.current === null} /></div>
        </Card>
      </div>

      <Block
        title="Day-wise cash"
        aside="Carried over = carried in + received − used"
        description="All cash taken each day (Lagos dates, last 31 days, newest first). The Tout columns start on the day of the first batch. Open a day to see its slots and cash tickets."
      >
        {!days.ok ? (
          <Refused message={days.message} />
        ) : (
          <TableWrap>
            <thead>
              <tr>
                <Th>Day</Th><Th align="right">Ticket{' '}<br />cash</Th><Th align="right">Pass{' '}<br />cash</Th><Th align="right">Total{' '}<br />cash</Th>
                <Th align="right">Carried{' '}<br />in</Th><Th align="right">Received{' '}<br />from Tout</Th><Th align="right">Used{' '}<br />(counted for Tout)</Th><Th align="right">Carried{' '}<br />over</Th>
              </tr>
            </thead>
            <tbody>
              {[...days.data.days].reverse().map((d) => (
                <Tr key={d.date}>
                  <Td>
                    <Link href={dayHref(d.date)} className="font-medium text-accent underline-offset-2 hover:underline" aria-label={`Open the day sheet of ${dayLabel(d.date)}`}>
                      {dayLabel(d.date)} <span aria-hidden="true">›</span>
                    </Link>
                  </Td>
                  <Td variant="amount">{cashCell(d.tickets)}</Td>
                  <Td variant="amount">{cashCell(d.passes)}</Td>
                  <Td variant="amount">{cashCell(d.total)}</Td>
                  <Td variant="amount">{toutCell(d.carriedIn)}</Td>
                  <Td variant="amount">{toutCell(d.received)}</Td>
                  <Td variant="amount">{usedCell(d.used, d.usedKobo)}</Td>
                  <Td variant="amount">{toutCell(d.carriedOver)}</Td>
                </Tr>
              ))}
            </tbody>
          </TableWrap>
        )}
      </Block>

      <Block title="Monthly cash" aside={months.ok ? `${months.data.year}` : undefined} description="All cash taken each month this year, and how much of it was counted for Tout.">
        {!months.ok ? (
          <Refused message={months.message} />
        ) : (
          <TableWrap>
            <thead>
              <tr><Th>Month</Th><Th align="right">Ticket cash</Th><Th align="right">Pass cash</Th><Th align="right">Counted for Tout</Th></tr>
            </thead>
            <tbody>
              {months.data.months.filter((m) => m.tickets.count + m.passes.count > 0).map((m) => (
                <Tr key={m.month}>
                  <Td>{monthLabel(m.month)}</Td>
                  <Td variant="amount">{naira(m.tickets.kobo)} ({m.tickets.count})</Td>
                  <Td variant="amount">{naira(m.passes.kobo)} ({m.passes.count})</Td>
                  <Td variant="amount">{naira(m.tout.kobo)} ({m.tout.count})</Td>
                </Tr>
              ))}
              {months.data.months.every((m) => m.tickets.count + m.passes.count === 0) ? (
                <Tr><Td>No cash this year.</Td><Td /><Td /><Td /></Tr>
              ) : null}
            </tbody>
          </TableWrap>
        )}
      </Block>

      <Block title="Batches" description="Every batch Tout gave, newest first, and when its cash was handed over to Tout.">
        {!batches.ok ? (
          <Refused message={batches.message} />
        ) : batches.data.batches.length === 0 ? (
          <Empty>{batches.data.message ?? 'No batch recorded yet'}.</Empty>
        ) : (
          <TableWrap>
            <thead>
              <tr><Th>Batch</Th><Th>Started</Th><Th>Used</Th><Th align="right">Cash</Th><Th>Pass cash</Th><Th>Handed over to Tout</Th><Th>History</Th></tr>
            </thead>
            <tbody>
              {batches.data.batches.map((b, i) => (
                <Tr key={b.seq}>
                  <Td variant="mono">{b.seq}</Td>
                  <Td>{lagosTime(b.startedAt)}<p className="text-xs text-ink-soft">{b.startedBy}</p></Td>
                  <Td>
                    {usedLine(b)}
                    {i === 0 ? <div className="mt-2"><CorrectSizeForm seq={b.seq} size={b.size} /></div> : null}
                  </Td>
                  <Td variant="amount">{naira(b.kobo)}</Td>
                  <Td>{b.includePassCash ? 'included' : 'not included'}</Td>
                  <Td>
                    {b.handedOver ? (
                      <div className="space-y-1">
                        <Pill tone="good">{handedOverLine(b.handedOver)}</Pill>
                        <p className="text-xs text-ink-soft">{lagosTime(b.handedOver.at)} by {b.handedOver.by}</p>
                        {afterLine(b.handedOver) ? <p className="text-xs font-medium text-pending">{afterLine(b.handedOver)}</p> : null}
                        <UndoHandedOverForm seq={b.seq} />
                      </div>
                    ) : (
                      <MarkHandedOverForm seq={b.seq} />
                    )}
                  </Td>
                  <Td>
                    {b.history && b.history.length > 0 ? (
                      <ul className="space-y-1 text-xs text-ink-soft">
                        {b.history.map((h, k) => (
                          <li key={k}>
                            {lagosTime(h.at)} · {h.by}: {historyLine(h)}
                          </li>
                        ))}
                      </ul>
                    ) : '—'}
                  </Td>
                </Tr>
              ))}
            </tbody>
          </TableWrap>
        )}
      </Block>

      <Card title="Settings" description="The cap applies from the next batch: past days never change. The warning level applies now. Pass cash is never counted for Tout.">
        <div className="mt-3">
          <ToutSettingsForm batchSize={o.settings.batchSize} warnLeft={o.settings.warnLeft} />
        </div>
      </Card>
    </>
  );
}
