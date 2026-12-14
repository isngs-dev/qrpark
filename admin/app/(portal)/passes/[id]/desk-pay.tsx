'use client';

import { useEffect, useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { lagosTime, naira } from '@/lib/config-types';
import { checkPaymentNow, payNow, stopCheckout } from '@/lib/passes-actions';
import {
  DESK_POLL_MS,
  DESK_RELOAD_TEXT,
  deskCheckoutLive,
  DESK_STOP_WARNING,
  deskPayLink,
  gatewayLabel,
  shouldPoll,
  type DeskPay,
  type DeskPayOpened,
  type OnlinePayment,
} from '@/lib/passes-types';
import { qrDrawing } from '@/lib/qr';
import { Card } from '../../settings/form-bits';

function Frame({ children }: { children: React.ReactNode }) {
  return (
    <div className="mt-5" data-testid="desk-pay">
      <Card
        title="Pay by card or bank transfer now"
        description="At the desk, without email: a QR the holder scans, or the checkout opened on this device. The period is PAID only when the gateway confirms it."
      >
        {children}
      </Card>
    </div>
  );
}

/**
 * PASS-2c: "Pay by card or bank transfer now", on the pass page. Written new.
 *
 * Pay now makes ONE pay link (shown here, never emailed) and ONE checkout
 * with the server's gateway. The answer holds the link's token once: it lives
 * in this component's state only, to draw the QR of PASS_PAY_URL#token IN THE
 * PAGE (lib/qr.ts, no outside service), and is gone when the page is left or
 * reloaded. "Open the checkout on this device" opens the gateway's own page.
 *
 * While the checkout may still be paid the page refreshes itself every 5
 * seconds (router.refresh: a read of the pass, nothing else), and stops when
 * the period is PAID, when the payment ended, when the backend says 45 minutes
 * have passed (its own clock; this page never reads the device's), or while
 * the tab is hidden. PAID shows only when the backend says so, and the backend
 * says so only on the gateway's verify answer.
 */
export function DeskPayPanel({
  passId,
  periodId,
  amountKobo,
  deskPay,
  online,
  paidPeriods,
  idempotencyKey,
}: {
  passId: string;
  /** The period waiting for payment, or null once none is (it was paid). */
  periodId: string | null;
  amountKobo: number | null;
  deskPay: DeskPay | null;
  online: OnlinePayment | null;
  /** The pass's paid periods, as the backend now sees them (to show PAID for the one this page opened). */
  paidPeriods: Array<{ id: string; method: string; paidAt: string; amountKobo: number }>;
  idempotencyKey: string;
}) {
  const router = useRouter();
  const [shown, setShown] = useState<(DeskPayOpened & { periodId: string }) | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [confirmStop, setConfirmStop] = useState(false);
  const [stopNote, setStopNote] = useState('');
  // Has the (refreshed) page shown the checkout this page opened? Until it has, it is not "ended".
  const [seenOnline, setSeenOnline] = useState(false);
  const [pending, start] = useTransition();
  const tick = useRef<ReturnType<typeof setInterval> | null>(null);

  const paid = shown ? (paidPeriods.find((x) => x.id === shown.periodId) ?? null) : null;
  const samePeriod = shown !== null && periodId !== null && shown.periodId === periodId;
  const pendingNow = shown !== null && deskCheckoutLive({ paid: paid !== null, onlineNow: online !== null && samePeriod, seenOnline });

  useEffect(() => {
    if (shown && online !== null && samePeriod && !seenOnline) setSeenOnline(true);
  }, [shown, online, samePeriod, seenOnline]);

  // The read-only refresh while a checkout this page opened may still be paid.
  useEffect(() => {
    if (!shown) return;
    const step = () => {
      const go = shouldPoll({ paid: paid !== null, pending: pendingNow, checkoutExpired: online?.checkoutExpired ?? false, hidden: document.visibilityState === 'hidden' });
      if (go) router.refresh();
    };
    tick.current = setInterval(step, DESK_POLL_MS);
    return () => {
      if (tick.current) clearInterval(tick.current);
    };
  }, [shown, paid, pendingNow, online?.checkoutExpired, router]);

  // Paid, or the payment ended: the token is no longer needed.
  useEffect(() => {
    if (shown?.token && (paid !== null || !pendingNow)) setShown((s) => (s ? { ...s, token: undefined, checkoutUrl: null } : s));
  }, [paid, pendingNow, shown?.token]);

  function open() {
    if (!periodId) return;
    setError(null);
    setNote(null);
    start(async () => {
      const answer = await payNow(passId, periodId, idempotencyKey);
      if (!answer.ok) {
        setError(answer.error);
        return;
      }
      if (answer.opened.state === 'CHECKOUT' || answer.opened.state === 'WAIT') {
        setSeenOnline(false);
        setShown({ ...answer.opened, periodId });
      }
      else setError(answer.opened.message);
      router.refresh();
    });
  }

  function check() {
    if (!periodId) return;
    start(async () => {
      const answer = await checkPaymentNow(passId, periodId);
      setNote(answer.message);
      router.refresh();
    });
  }

  function stop() {
    if (!periodId) return;
    start(async () => {
      const answer = await stopCheckout(passId, periodId, stopNote);
      setConfirmStop(false);
      if (!answer.ok) {
        setError(answer.message);
        return;
      }
      setShown(null);
      setStopNote('');
      setNote(answer.message);
      router.refresh();
    });
  }

  // ---- paid, as the backend says (on the gateway's verify answer)
  if (shown && paid) {
    return (
      <Frame>
        <p role="status" data-testid="desk-paid" className="rounded-md bg-good-wash px-4 py-3 text-sm text-good">
          PAID: {gatewayLabel(shown.provider)} confirmed {naira(paid.amountKobo)} ({paid.method === 'TRANSFER' ? 'bank transfer' : 'card'}) at {lagosTime(paid.paidAt)}.
          The sticker can be printed now.
        </p>
      </Frame>
    );
  }
  if (periodId === null || amountKobo === null) return null;

  const label = gatewayLabel(online?.provider ?? deskPay?.provider);
  const stopBlock = (
    <div className="mt-3">
      {confirmStop ? (
        <div role="alertdialog" aria-label="Stop this checkout?" className="space-y-2 rounded-md border border-bad px-3 py-3" data-testid="stop-confirm">
          <p className="text-sm font-semibold">Stop this checkout?</p>
          <p className="text-sm">{DESK_STOP_WARNING}</p>
          <p className="text-xs text-ink-soft">{label} is asked first: if it says paid, the period is marked PAID instead; if it does not answer, nothing changes.</p>
          <label htmlFor="stop-note" className="block text-xs font-medium text-ink-soft">Note (optional, kept in the audit log)</label>
          <input id="stop-note" maxLength={200} value={stopNote} onChange={(e) => setStopNote(e.target.value)} placeholder="e.g. holder will pay cash" className="w-full max-w-md rounded-md border border-line bg-surface px-3 py-2 text-sm" />
          <div className="flex gap-2">
            <button type="button" onClick={stop} disabled={pending} className="rounded-md bg-bad px-3 py-1.5 text-sm font-medium text-paper disabled:opacity-60">
              {pending ? 'Asking…' : 'Yes, stop this checkout'}
            </button>
            <button type="button" onClick={() => setConfirmStop(false)} className="rounded-md px-3 py-1.5 text-sm text-ink-soft">Keep it open</button>
          </div>
        </div>
      ) : (
        <button type="button" onClick={() => setConfirmStop(true)} className="rounded-md border border-line px-3 py-1.5 text-sm text-ink">
          Stop this checkout…
        </button>
      )}
    </div>
  );
  const messages = (
    <>
      {error ? <p role="alert" className="mt-3 rounded-md bg-bad-wash px-3 py-2 text-sm text-bad">{error}</p> : null}
      {note ? <p role="status" className="mt-3 rounded-md bg-surface-sunk px-3 py-2 text-sm">{note}</p> : null}
    </>
  );

  // ---- a checkout this page opened: the QR, while the token is held
  if (shown && shown.token && shown.payUrl && pendingNow) {
    const qr = qrDrawing(deskPayLink(shown.payUrl, shown.token));
    return (
      <Frame>
      <div data-testid="desk-qr">
        <div className="flex flex-wrap items-start gap-5">
          <svg viewBox={`0 0 ${qr.size} ${qr.size}`} role="img" aria-label="QR of the pay link" shapeRendering="crispEdges" className="h-56 w-56 shrink-0 rounded-md bg-[#fff]">
            <rect width={qr.size} height={qr.size} fill="#fff" />
            <path d={qr.path} fill="#000" />
          </svg>
          <div className="max-w-md space-y-3 text-sm">
            <p>
              The holder scans this with their phone and pays <span className="font-mono font-semibold">{naira(amountKobo)}</span> by card or bank transfer
              on {label}&rsquo;s page. Or open the checkout here and let them pay on this device.
            </p>
            {shown.checkoutUrl ? (
              <a href={shown.checkoutUrl} target="_blank" rel="noopener noreferrer" className="inline-block rounded-md bg-ink px-3 py-1.5 font-medium text-paper">
                Open the checkout on this device
              </a>
            ) : (
              <p className="text-pending">{shown.message}</p>
            )}
            <p className="text-ink-soft">
              Waiting for {label}… this page checks by itself every 5 seconds and shows PAID only when {label} confirms it. The QR works until {lagosTime(shown.expiresAt)},
              and is not shown again once you leave or reload this page.
            </p>
            <button type="button" onClick={check} disabled={pending} className="rounded-md border border-line px-3 py-1.5 text-ink disabled:opacity-60">
              Check payment now
            </button>
          </div>
        </div>
        {stopBlock}
        {messages}
      </div>
      </Frame>
    );
  }

  // ---- a checkout is open, but this page does not hold its QR (reloaded, or it was emailed)
  if (online) {
    return (
      <Frame>
      <div data-testid="desk-open">
        <p className="text-sm">
          An online payment is in progress with {label}, started {lagosTime(online.startedAt)}{' '}
          {online.via === 'DESK' ? 'at the desk' : 'from the emailed link'}. Nothing can be changed, and cash is not taken, until it ends.
          {online.checkoutExpired ? ' Its checkout page has closed; a bank transfer may still be confirmed.' : ''}
        </p>
        {online.via === 'DESK' ? (
          <p role="note" data-testid="desk-reload" className="mt-2 rounded-md bg-pending-wash px-3 py-2 text-sm text-pending">{DESK_RELOAD_TEXT}</p>
        ) : null}
        <div className="mt-3 flex flex-wrap gap-2">
          <button type="button" onClick={check} disabled={pending} className="rounded-md border border-line px-3 py-1.5 text-sm text-ink disabled:opacity-60">
            Check payment now
          </button>
        </div>
        {stopBlock}
        {messages}
      </div>
      </Frame>
    );
  }

  // ---- nothing in progress: offer it, or say why not
  if (!deskPay) return null;
  if (!deskPay.available) {
    return (
      <Frame>
        <p data-testid="desk-unavailable" className="text-sm text-ink-soft">
          Not available on this server now: {deskPay.reason}
        </p>
      </Frame>
    );
  }
  return (
    <Frame>
    <div className="space-y-2">
      <p className="text-xs text-ink-soft">
        For a holder at the desk: shows a QR they scan to pay {naira(amountKobo)} on {label} (card or bank transfer), or opens the checkout on this device. No email
        needed. Replaces an emailed link that is still live. The amount is then fixed until the payment ends.
      </p>
      <button type="button" onClick={open} disabled={pending} data-testid="pay-now" className="rounded-md bg-ink px-3 py-1.5 text-sm font-medium text-paper disabled:opacity-60">
        {pending ? 'Opening…' : 'Pay by card or bank transfer now'}
      </button>
      {messages}
    </div>
    </Frame>
  );
}
