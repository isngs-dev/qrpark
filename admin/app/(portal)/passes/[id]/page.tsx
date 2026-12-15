import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import { lagosTime, naira } from '@/lib/config-types';
import { getPass } from '@/lib/passes';
import { EMAIL_STATUS_BAD, EMAIL_STATUS_LABELS, LINK_REVOKE_LABELS, LINK_STATE_LABELS, MAIL_DELIVERY_TEXT, PASS_STATE_LABELS, PASS_STATE_TONES, gatewayLabel, monthsLabel, reminderLine, type EmailInfo, type PassView } from '@/lib/passes-types';
import { dayLabel, METHOD_LABELS } from '@/lib/reports-types';
import { Refused } from '../../report-frame';
import { Card } from '../../settings/form-bits';
import { Pill, TableWrap, Td, Th, Tr } from '../../ui';
import { flagLabel } from '@/lib/pass-visits-types';
import { CloseVisitForm } from '../../pass-visits/close-visit-form';
import { AmountForm, CancelForm, CashForm, RenewForm, ResendReceiptForm, RevokeLinkForm, SendLinkForm } from './pass-forms';
import { DeskPayPanel } from './desk-pay';
import { BackLink } from '../../back-link';

export const metadata = { title: 'Pass · QR Parking Admin' };

/**
 * PASS-1: one pass. Written new. Holder details (phone and email for admins
 * only), the receipt as an audited download, the periods, and the actions the
 * pass allows now: change the amount until a payment exists, confirm cash,
 * print the sticker once paid, renew, or cancel while nothing was ever paid.
 * PASS-2: email the holder a payment link (Monnify: card or bank transfer),
 * send a new one, or revoke it; the link's state and its email's answer.
 * PASS-2c: pay at the desk (desk-pay.tsx), through the server's gateway; a
 * Back button. The backend decides every one again; this page only offers them.
 */
export default async function PassPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { id } = await params;
  const input = await searchParams;
  const result = await getPass(id);
  if (!result.ok) return <Refused message={result.message} />;
  const p = result.data;
  const waiting = p.awaitingPayment;
  const firstPaid = p.periods.some((x) => x.status !== 'UNPAID');
  // One key per drawing of this page: a double click sends it twice, and the backend records one payment.
  const cashKey = randomUUID();
  // PASS-2c: one key per drawing of this page for "Pay now" too: a double click opens one checkout.
  const deskKey = randomUUID();
  const paidPeriods = p.periods.flatMap((x) => (x.paid ? [{ id: x.id, method: x.paid.method, paidAt: x.paid.paidAt, amountKobo: x.amountKobo }] : []));
  // After "Confirm cash": the period just recorded, from the backend's own answer.
  const inside = p.insideNow ?? null;
  const visits = p.visits ?? [];
  const recorded = typeof input.cash === 'string' ? p.periods.find((x) => String(x.seq) === input.cash && x.paid) : undefined;

  return (
    <>
      <BackLink fallback="/passes" />
      <p className="mb-1 text-sm"><Link href="/passes" className="text-ink-soft underline">Passes</Link></p>
      <div className="mb-5 flex flex-wrap items-center gap-3">
        <h1 className="font-display text-[21px] font-bold text-ink">{p.holderName}</h1>
        <span className="rounded-md border border-line px-2 py-0.5 font-mono text-sm">{p.plate}</span>
        <Pill tone={PASS_STATE_TONES[p.state]}>{PASS_STATE_LABELS[p.state]}</Pill>
        <span className="text-sm text-ink-soft">
          {p.validUntil ? `Valid until ${dayLabel(p.validUntil)}` : 'No paid period yet'} · today is {dayLabel(p.today)} (Lagos)
        </span>
        {inside ? (
          <span data-testid="inside-now">
            <Pill tone={inside.fromEarlierDay ? 'pending' : 'good'}>
              Inside now, since {lagosTime(inside.since)} at {inside.gate.name}
              {inside.fromEarlierDay ? ' (an earlier day: exit not scanned?)' : ''}
            </Pill>
          </span>
        ) : null}
      </div>

      <div className="grid gap-5 lg:grid-cols-2">
        <Card title="Holder and vehicle" description="Phone, email and the receipt are for admins only.">
          <dl className="grid grid-cols-[9rem_1fr] gap-y-1.5 text-sm">
            <dt className="text-ink-soft">Phone</dt><dd>{p.phone}</dd>
            <dt className="text-ink-soft">Email</dt><dd>{p.email ?? '—'}</dd>
            <dt className="text-ink-soft">Customer category</dt><dd>{p.customerCategory.name}</dd>
            <dt className="text-ink-soft">Vehicle type</dt><dd>{p.vehicleCategory.name}</dd>
            <dt className="text-ink-soft">Created</dt><dd>{lagosTime(p.createdAt)} by {p.createdBy}</dd>
            <dt className="text-ink-soft">Receipt</dt>
            <dd>
              {p.hasReceipt ? (
                <a href={`/receipts/${p.id}`} className="text-accent underline">Download receipt image</a>
              ) : (
                <span className="text-ink-soft">None (not needed for this category)</span>
              )}
              {p.hasReceipt ? <span className="ml-2 text-xs text-ink-soft">every download is in the audit log</span> : null}
            </dd>
          </dl>
        </Card>

        <Card title="Sticker" description="One QR for the life of the pass: a reprint or a renewal prints the same QR.">
          {p.state === 'CANCELLED' ? (
            <p className="text-sm text-ink-soft">This pass is cancelled: no sticker.</p>
          ) : p.sticker === null ? (
            <div className="flex flex-wrap items-center gap-3">
              <button type="button" disabled className="rounded-md bg-ink px-3 py-1.5 text-sm font-medium text-paper opacity-50">Print sticker</button>
              <span className="text-sm text-ink-soft">No sticker until the first payment is confirmed.</span>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-3">
              <Link href={`/passes/${p.id}/sticker`} className="rounded-md bg-ink px-3 py-1.5 text-sm font-medium text-paper">
                {p.sticker.printed ? 'Reprint sticker' : 'Print sticker'}
              </Link>
              <span className="text-sm text-ink-soft">
                {p.sticker.printed ? `QR issued for printing ${p.sticker.printCount} time${p.sticker.printCount === 1 ? '' : 's'}, first ${lagosTime(p.sticker.firstPrintedAt)}` : 'Paid: not printed yet.'}
              </span>
            </div>
          )}
        </Card>
      </div>

      {recorded ? (
        <div role="status" className="mt-5 rounded-md bg-good-wash px-4 py-3 text-sm text-good">
          {input.again === '1' ? 'Already recorded (the same confirmation arrived twice; nothing new was written): ' : 'Recorded: '}
          {naira(recorded.amountKobo)} {(METHOD_LABELS[recorded.paid?.method ?? ''] ?? '').toLowerCase()} for {monthsLabel(recorded.months)}, valid{' '}
          {dayLabel(recorded.startDate ?? '')} to {dayLabel(recorded.endDate ?? '')}.
          {p.sticker && !p.sticker.printed ? ' The sticker can be printed now.' : ''}
        </div>
      ) : null}

      {p.cancelled ? (
        <div className="mt-5 rounded-md bg-bad-wash px-4 py-3 text-sm text-bad">
          Cancelled {lagosTime(p.cancelled.at)} by {p.cancelled.by}: {p.cancelled.reason}. The plate is free for a new pass.
        </div>
      ) : null}

      {waiting && p.state !== 'CANCELLED' ? (
        <div className="mt-5">
          <Card
            title={waiting.seq === 1 ? 'Waiting for payment' : `Renewal waiting for payment (period ${waiting.seq})`}
            description={
              waiting.seq === 1
                ? 'The pass starts on the day its payment is confirmed (Lagos), and gets its QR then.'
                : 'Its dates are set when it is paid: the day after the current end date, or the day it is paid if that is later.'
            }
          >
            <p className="mb-4 text-sm">
              {monthsLabel(waiting.months)} · <span className="font-mono font-semibold">{naira(waiting.amountKobo)}</span>
              {waiting.amountFrozen ? (
                <span className="ml-2 text-xs text-ink-soft">
                  {waiting.linkLive && !waiting.paymentPending ? '(fixed while the payment link is live: revoke it to change the amount)' : '(fixed: a payment exists for it)'}
                </span>
              ) : null}
            </p>
            <div className="grid gap-5 md:grid-cols-2">
              {waiting.paymentPending ? (
                <p className="text-sm text-ink-soft" data-testid="cash-blocked">
                  Cash cannot be taken while an online payment is in progress. If the holder wants to pay cash: Stop this checkout (below), then confirm the cash.
                </p>
              ) : (
                <CashForm passId={p.id} periodId={waiting.periodId} amountLabel={naira(waiting.amountKobo)} idempotencyKey={cashKey} />
              )}
              {waiting.amountFrozen ? null : <AmountForm passId={p.id} periodId={waiting.periodId} />}
            </div>
            <PayLinkPanel pass={p} />
          </Card>
        </div>
      ) : null}

      {p.state !== 'CANCELLED' ? (
        // Always in the same place (it draws its own card, or nothing), so it keeps its QR while the page refreshes itself, and shows PAID when it comes.
        <DeskPayPanel
          passId={p.id}
          periodId={waiting?.periodId ?? null}
          amountKobo={waiting?.amountKobo ?? null}
          deskPay={p.deskPay ?? null}
          online={waiting?.online ?? null}
          paidPeriods={paidPeriods}
          idempotencyKey={deskKey}
        />
      ) : null}

      <EmailsPanel pass={p} />

      {!waiting && firstPaid && p.state !== 'CANCELLED' ? (
        <div className="mt-5">
          <Card title="Renew" description="A new period, paid like the first. The same QR stays valid; nothing needs reprinting.">
            <RenewForm passId={p.id} allowedMonths={p.allowedMonths} />
          </Card>
        </div>
      ) : null}

      <div className="mt-5">
        <Card title="Periods" description="Dates are Lagos calendar dates, set by the database when the payment was confirmed.">
          <TableWrap>
            <thead>
              <tr><Th>#</Th><Th>Duration</Th><Th align="right">Amount</Th><Th>From</Th><Th>To</Th><Th>Paid</Th><Th>Opened</Th></tr>
            </thead>
            <tbody>
              {p.periods.map((x) => (
                <Tr key={x.id}>
                  <Td>{x.seq}</Td>
                  <Td>{monthsLabel(x.months)}</Td>
                  <Td variant="amount">{naira(x.amountKobo)}</Td>
                  <Td>{x.startDate ? dayLabel(x.startDate) : '—'}</Td>
                  <Td>{x.endDate ? dayLabel(x.endDate) : '—'}</Td>
                  <Td>
                    {x.paid ? (
                      <>{METHOD_LABELS[x.paid.method] ?? x.paid.method}, {lagosTime(x.paid.paidAt)} by {x.paid.by}</>
                    ) : x.status === 'IMPORTED' ? 'Imported' : <span className="text-pending">not paid</span>}
                  </Td>
                  <Td>{lagosTime(x.createdAt)} by {x.createdBy}</Td>
                </Tr>
              ))}
            </tbody>
          </TableWrap>
        </Card>
      </div>

      {inside ? (
        <div className="mt-5">
          <Card
            title="Inside now"
            description="Shown inside since the entry scan below. If the car has left (an exit scan was missed), close the visit with a reason. Audited."
          >
            <p className="mb-3 text-sm">
              Entered {lagosTime(inside.since)} at {inside.gate.name}.
              {inside.fromEarlierDay ? <span className="ml-1 font-medium text-pending">That was an earlier day: the exit was probably not scanned.</span> : null}
            </p>
            <CloseVisitForm visitId={inside.visitId} passId={p.id} />
          </Card>
        </div>
      ) : null}

      <div className="mt-5">
        <Card title="Visits" description="The latest 50 entries and exits at the gates, newest first. Lagos time.">
          {visits.length === 0 ? (
            <p className="text-sm text-ink-soft">No visit yet.</p>
          ) : (
            <TableWrap>
              <thead>
                <tr><Th>Entered</Th><Th>Left</Th><Th>How it closed</Th><Th>Flag</Th></tr>
              </thead>
              <tbody>
                {visits.map((v) => {
                  const flag = flagLabel(v);
                  return (
                    <Tr key={v.id}>
                      <Td>{v.entry ? <>{lagosTime(v.entry.at)} · {v.entry.gate.name}</> : <span className="text-ink-soft">no entry recorded</span>}</Td>
                      <Td>{v.open ? <Pill tone={v.fromEarlierDay ? 'pending' : 'good'}>inside now</Pill> : lagosTime(v.exit?.at ?? v.closedByAdmin?.at)}</Td>
                      <Td>
                        {v.closedByAdmin ? (
                          <span className="whitespace-normal">Closed by {v.closedByAdmin.by?.name ?? 'an admin'}: {v.closedByAdmin.reason}</span>
                        ) : v.exit ? (
                          <>Exit scan at {v.exit.gate.name}{v.exit.operator ? ` by ${v.exit.operator.name}` : ''}</>
                        ) : '—'}
                      </Td>
                      <Td>{flag ? <Pill tone="pending">{flag}</Pill> : <span className="text-ink-soft">—</span>}</Td>
                    </Tr>
                  );
                })}
              </tbody>
            </TableWrap>
          )}
          <p className="mt-2 text-xs"><Link href="/pass-visits" className="text-ink-soft underline">All pass visits</Link></p>
        </Card>
      </div>

      {p.canCancel ? (
        <div className="mt-5">
          <Card title="Cancel this pass" description="Only while nothing was ever paid and no online payment is in progress. The plate becomes free. Audited, with your reason.">
            <CancelForm passId={p.id} />
          </Card>
        </div>
      ) : null}
    </>
  );
}

/**
 * PASS-2b: the latest payment-link email and receipt email, each with its
 * status and time (plan section 7.5). Bounced and dropped are in red; a
 * receipt that did not reach the holder offers "Send receipt again".
 */
function EmailsPanel({ pass: p }: { pass: PassView }) {
  const emails = p.emails;
  const notice = p.mailDelivery ? MAIL_DELIVERY_TEXT[p.mailDelivery] : null;
  // PASS-4: the reminder line shows once a period has an end date.
  if (!emails?.link && !emails?.receipt && !emails?.reminder && !notice) return null;
  const reminder = emails?.reminder ? reminderLine(emails.reminder, (iso) => lagosTime(iso).split(',')[0]) : null;
  const row = (title: string, e: EmailInfo | null) => (
    <>
      <dt className="text-ink-soft">{title}</dt>
      <dd>
        {e ? (
          <>
            <span className={EMAIL_STATUS_BAD.has(e.status) ? 'font-semibold text-bad' : ''}>{EMAIL_STATUS_LABELS[e.status]}</span>
            <span className="ml-2 text-ink-soft">
              {lagosTime(e.at)}
              {e.periodSeq ? ` · period ${e.periodSeq}` : ''}
              {e.status === 'SENDING' && e.attempts > 0 ? ` · attempt ${e.attempts} of 5 failed, trying again` : ''}
            </span>
          </>
        ) : 'none sent'}
      </dd>
    </>
  );
  const receipt = emails?.receipt ?? null;
  return (
    <div className="mt-5">
    <Card title="Emails">
      {notice ? <p className="mb-3 text-sm text-pending" data-testid="mail-delivery">{notice}</p> : null}
      {receipt && EMAIL_STATUS_BAD.has(receipt.status) ? (
        <p className="mb-3 text-sm font-semibold text-bad" data-testid="receipt-not-sent">Receipt email not sent</p>
      ) : null}
      <dl className="mb-3 grid grid-cols-[11rem_1fr] gap-y-1 text-sm" data-testid="emails">
        {row('Payment link email', emails?.link ?? null)}
        {row('Receipt email', receipt)}
        {reminder ? (
          <>
            <dt className="text-ink-soft">Reminder</dt>
            <dd data-testid="reminder" className={reminder.bad ? 'font-semibold text-bad' : ''}>{reminder.text}</dd>
          </>
        ) : null}
      </dl>
      {receipt?.resendable && receipt.periodId && p.mailDelivery !== 'off' ? <ResendReceiptForm passId={p.id} periodId={receipt.periodId} /> : null}
    </Card>
    </div>
  );
}

/**
 * PASS-2: the period's payment link. The holder pays on the server's gateway
 * (PASS-2c: Paystack or Monnify; card or bank transfer); the period becomes
 * PAID only when that gateway confirms it to the backend. The token is never
 * shown here: only its hash is stored.
 */
function PayLinkPanel({ pass: p }: { pass: PassView }) {
  const waiting = p.awaitingPayment!;
  const link = p.payLink ?? null;
  const live = link !== null && (link.state === 'LIVE' || link.state === 'EXPIRED') && waiting.linkLive;
  return (
    <div className="mt-5 border-t border-line pt-4" data-testid="pay-link">
      <h3 className="mb-2 text-sm font-semibold">Payment link (card or bank transfer)</h3>
      {link === null ? (
        <p className="mb-3 text-sm text-ink-soft">No link sent yet.</p>
      ) : (
        <dl className="mb-3 grid grid-cols-[9rem_1fr] gap-y-1 text-sm">
          <dt className="text-ink-soft">Link</dt>
          <dd>
            <Pill tone={link.state === 'LIVE' ? 'good' : link.state === 'USED' ? 'good' : 'pending'}>{LINK_STATE_LABELS[link.state]}</Pill>
            {link.state === 'REVOKED' && link.revokedReason ? (
              <span className="ml-2 text-ink-soft">
                {lagosTime(link.revokedAt)}{link.revokedBy ? ` by ${link.revokedBy}` : ''}: {LINK_REVOKE_LABELS[link.revokedReason]}
              </span>
            ) : null}
            {link.state === 'EXPIRED' ? <span className="ml-2 text-ink-soft">It still fixes the amount until you revoke it or send a new one.</span> : null}
          </dd>
          <dt className="text-ink-soft">{link.via === 'DESK' ? 'Made' : 'Sent'}</dt>
          <dd>{lagosTime(link.createdAt)} by {link.createdBy}</dd>
          <dt className="text-ink-soft">Works until</dt>
          <dd>{lagosTime(link.expiresAt)}</dd>
          <dt className="text-ink-soft">Email</dt>
          <dd>
            {link.via === 'DESK' ? (
              <span data-testid="link-desk">Shown at the desk (no email)</span>
            ) : link.email ? (
              <span className={EMAIL_STATUS_BAD.has(link.email.status) ? 'font-medium text-bad' : ''}>
                {EMAIL_STATUS_LABELS[link.email.status]}
              </span>
            ) : '—'}
            {link.email && (link.email.status === 'NO_ANSWER' || link.email.status === 'BOUNCED' || link.email.status === 'DROPPED') && live ? (
              <span className="ml-2 text-ink-soft">The holder may not have it. Revoke it, or send a new link.</span>
            ) : null}
          </dd>
          <dt className="text-ink-soft">Opened</dt>
          <dd>
            {link.openCount === 0 ? 'not yet' : `${link.openCount} time${link.openCount === 1 ? '' : 's'}, first ${lagosTime(link.firstOpenedAt)}`}
            <span className="ml-2 text-xs text-ink-soft">a hint only: email scanners may open links too</span>
          </dd>
        </dl>
      )}
      {waiting.paymentPending ? (
        <p className="mb-3 text-sm text-pending">
          An online payment was started and is waiting for {gatewayLabel(waiting.online?.provider)}. Nothing can be sent or changed until it ends.
        </p>
      ) : null}
      <div className="grid gap-5 md:grid-cols-2">
        {waiting.paymentPending ? null : p.mailDelivery === 'off' ? (
          <p className="text-sm text-ink-soft" data-testid="mail-off">Email is off on this server: a payment link cannot be sent. Take cash, or ask the server administrator to turn email on.</p>
        ) : (
          <SendLinkForm passId={p.id} periodId={waiting.periodId} amountLabel={naira(waiting.amountKobo)} email={p.email ?? ''} replaces={live} />
        )}
        {live ? <RevokeLinkForm passId={p.id} periodId={waiting.periodId} /> : null}
      </div>
    </div>
  );
}
