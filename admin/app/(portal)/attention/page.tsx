import Link from 'next/link';
import { api } from '@/lib/api';
import { ATTENTION_LABELS, attentionState, type AttentionRow } from '@/lib/attention-types';
import { lagosTime, naira } from '@/lib/config-types';
import { gatewayName, METHOD_LABELS } from '@/lib/reports-types';
import { Refused } from '../report-frame';
import { Empty, Pill, TableWrap, Td, Th, Tr } from '../ui';
import { HandledForm } from './handled-form';

export const metadata = { title: 'Transfers needing attention · QR Parking Admin' };

/**
 * TRANSFER-1: payments Monnify reports money on that we did not accept (a part
 * or over payment, a method we did not offer, a reversal, a rejected
 * transfer). None of it is revenue and none of it made a ticket PAID. The
 * admin settles or refunds it outside this system (the Monnify dashboard),
 * then marks it handled here: that records only the mark and a note, audited.
 */
export default async function AttentionPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const input = await searchParams;
  const state = attentionState(input.state);
  const result = await api<AttentionRow[]>(`/admin/payments/attention?state=${state}`);
  if (!result.ok) return <Refused message={result.message} />;
  const rows = result.data;
  const tab = (s: typeof state, label: string) =>
    s === state ? (
      <span className="rounded-full bg-ink px-3 py-1 text-xs font-semibold text-paper">{label}</span>
    ) : (
      <Link href={`/attention?state=${s}`} className="rounded-full border border-line px-3 py-1 text-xs text-ink">{label}</Link>
    );

  return (
    <>
      <div className="mb-4 flex flex-wrap items-baseline justify-between gap-2">
        <h1 className="font-display text-[21px] font-bold text-ink">Transfers needing attention</h1>
        <p className="text-[12.5px] text-ink-soft">All times are Lagos time</p>
      </div>
      <div className="mb-4 rounded-[9px] bg-accent-wash px-4 py-3 text-[12.5px] text-accent">
        Money Monnify or Paystack reports that this system did not accept: a part or over payment, a method we did not offer, a reversal, a
        rejected transfer, or a payment for a pass cancelled meanwhile. None of it is revenue, and none of it paid a ticket or a pass. Confirm with the gateway named under Payment, settle or refund it in
        that gateway&apos;s dashboard, then mark it handled here. Marking it handled changes nothing about the payment or the ticket.
      </div>
      <div className="mb-4 flex gap-2">
        {tab('open', 'Not yet handled')}
        {tab('handled', 'Handled')}
        {tab('all', 'All')}
      </div>

      {rows.length === 0 ? (
        <Empty>{state === 'open' ? 'Nothing needs attention.' : 'None.'}</Empty>
      ) : (
        <TableWrap>
          <thead>
            <tr>
              <Th>Reported</Th><Th>Why</Th><Th>Ticket or pass</Th><Th align="right">Fee</Th><Th align="right">Gateway says received</Th>
              <Th>Method</Th><Th>Payment</Th><Th>Booth</Th><Th>Operator</Th><Th>Reference</Th><Th>Handled</Th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <Tr key={r.id}>
                <Td>{lagosTime(r.reportedAt)}</Td>
                <Td>
                  <Pill tone="bad">{ATTENTION_LABELS[r.reason] ?? r.reason}</Pill>
                  <p className="mt-1 max-w-[320px] text-xs whitespace-normal text-ink-soft">{r.text}</p>
                </Td>
                <Td variant="mono">
                  {r.pass ? (
                    <Link href={`/passes/${r.pass.id}`} className="text-accent underline">Pass {r.pass.plate} (period {r.pass.periodSeq})</Link>
                  ) : r.ticketNumber}
                </Td>
                <Td variant="amount">{naira(r.feeKobo)}</Td>
                <Td variant="amount">{r.amountReceivedKobo === null ? 'Not given' : naira(r.amountReceivedKobo)}</Td>
                <Td>{METHOD_LABELS[r.method] ?? r.method}</Td>
                <Td>{gatewayName(r.provider)}, {r.status.toLowerCase()} · not revenue</Td>
                <Td>{r.booth ? `${r.booth.name} (${r.booth.code})` : 'Pass (no booth)'}</Td>
                <Td>{r.operator}</Td>
                <Td variant="mono">{r.reference}</Td>
                <Td>
                  {r.handled ? (
                    <div className="text-xs">
                      <Pill tone="good">Handled off-system</Pill>
                      <p className="mt-1 text-ink-soft">{lagosTime(r.handled.at)} by {r.handled.by}</p>
                      {r.handled.note ? <p className="mt-0.5 text-ink">{r.handled.note}</p> : null}
                    </div>
                  ) : (
                    <HandledForm id={r.id} />
                  )}
                </Td>
              </Tr>
            ))}
          </tbody>
        </TableWrap>
      )}
      <p className="mt-8 border-t border-line pt-3 text-xs text-ink-soft">
        No refunds, reversals or corrections in this system. A refund is made in the gateway&apos;s own dashboard.
      </p>
    </>
  );
}
