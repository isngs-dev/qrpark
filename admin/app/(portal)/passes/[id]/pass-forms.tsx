'use client';

import { useActionState, useState } from 'react';
import { cancelPass, confirmPassCash, openRenewal, resendReceipt, revokePayLink, sendPayLink, setPeriodAmount, type ActionState } from '@/lib/passes-actions';
import { monthsLabel } from '@/lib/passes-types';
import { Feedback, SubmitButton } from '../../settings/form-bits';

/** PASS-1: the pass page's forms. Written new. Each posts through a Server Action; the backend decides. */

const input = 'mt-1 w-full rounded-md border border-line bg-surface px-3 py-2 text-sm';
const label = 'block text-xs font-medium text-ink-soft';

/**
 * "Confirm ₦N cash received": the amount on the button is the confirmation (no
 * "are you sure"). The key came with the page, so a double click posts once.
 */
export function CashForm({ passId, periodId, amountLabel, idempotencyKey }: { passId: string; periodId: string; amountLabel: string; idempotencyKey: string }) {
  const [state, action] = useActionState<ActionState, FormData>(confirmPassCash, {});
  return (
    <form action={action} className="space-y-2">
      <input type="hidden" name="passId" value={passId} />
      <input type="hidden" name="periodId" value={periodId} />
      <input type="hidden" name="idempotencyKey" value={idempotencyKey} />
      <p className="text-xs text-ink-soft">When the holder has paid you in cash. Recorded with your name, this device and the time; it shows in your cash on the Finance page.</p>
      <SubmitButton pendingLabel="Recording…">Confirm {amountLabel} cash received</SubmitButton>
      <Feedback state={state} />
    </form>
  );
}

export function AmountForm({ passId, periodId }: { passId: string; periodId: string }) {
  const [state, action] = useActionState<ActionState, FormData>(setPeriodAmount, {});
  return (
    <form action={action} className="space-y-2">
      <input type="hidden" name="passId" value={passId} />
      <input type="hidden" name="periodId" value={periodId} />
      <label htmlFor="amount" className={label}>Change the amount (₦)</label>
      <div className="flex gap-2">
        <input id="amount" name="amount" required inputMode="decimal" placeholder="e.g. 12000" className={input} />
        <SubmitButton variant="quiet" pendingLabel="…">Set</SubmitButton>
      </div>
      <p className="text-xs text-ink-soft">Possible while no payment link is live and no payment was ever started for this period. Every change is audited.</p>
      <Feedback state={state} />
    </form>
  );
}

/**
 * PASS-2: "Send payment link" / "Send a new link". One confirmation, because
 * sending freezes the amount: the button first shows what will be sent and to
 * whom; the second click sends.
 */
export function SendLinkForm({
  passId,
  periodId,
  amountLabel,
  email,
  replaces,
}: {
  passId: string;
  periodId: string;
  amountLabel: string;
  email: string;
  replaces: boolean;
}) {
  const [state, action] = useActionState<ActionState, FormData>(sendPayLink, {});
  const [confirming, setConfirming] = useState(false);
  const label = replaces ? 'Send a new link' : 'Send payment link';
  return (
    <form action={action} className="space-y-2" onSubmit={() => setConfirming(false)}>
      <input type="hidden" name="passId" value={passId} />
      <input type="hidden" name="periodId" value={periodId} />
      {confirming ? (
        <div className="space-y-2 rounded-md border border-line px-3 py-2">
          <p className="text-sm">
            Email a payment link for <span className="font-mono font-semibold">{amountLabel}</span> to <span className="font-medium">{email}</span>?
            {replaces ? ' The current link stops working.' : ''} The amount cannot be changed while the link is live.
          </p>
          <div className="flex gap-2">
            <SubmitButton pendingLabel="Sending…">Send</SubmitButton>
            <button type="button" onClick={() => setConfirming(false)} className="rounded-md px-3 py-1.5 text-sm text-ink-soft">Back</button>
          </div>
        </div>
      ) : (
        <button type="button" onClick={() => setConfirming(true)} className="rounded-md bg-ink px-3 py-1.5 text-sm font-medium text-paper">
          {label}…
        </button>
      )}
      <Feedback state={state} />
    </form>
  );
}

/** PASS-2: "Revoke link", with an optional note (audited). */
export function RevokeLinkForm({ passId, periodId }: { passId: string; periodId: string }) {
  const [state, action] = useActionState<ActionState, FormData>(revokePayLink, {});
  return (
    <form action={action} className="flex max-w-xl flex-wrap items-end gap-2">
      <input type="hidden" name="passId" value={passId} />
      <input type="hidden" name="periodId" value={periodId} />
      <div className="min-w-56 flex-1">
        <label htmlFor="revoke-note" className={label}>Note (optional)</label>
        <input id="revoke-note" name="note" maxLength={200} placeholder="e.g. wrong amount" className={input} />
      </div>
      <SubmitButton variant="quiet" pendingLabel="…">Revoke link</SubmitButton>
      <div className="w-full"><Feedback state={state} /></div>
    </form>
  );
}

/** PASS-2b: one button; a double click posts once (the form is pending). */
export function ResendReceiptForm({ passId, periodId }: { passId: string; periodId: string }) {
  const [state, action] = useActionState<ActionState, FormData>(resendReceipt, {});
  return (
    <form action={action} className="flex flex-wrap items-center gap-2">
      <input type="hidden" name="passId" value={passId} />
      <input type="hidden" name="periodId" value={periodId} />
      <SubmitButton variant="quiet" pendingLabel="Sending…">Send receipt again</SubmitButton>
      <div className="w-full"><Feedback state={state} /></div>
    </form>
  );
}

export function RenewForm({ passId, allowedMonths }: { passId: string; allowedMonths: number[] }) {
  const [state, action] = useActionState<ActionState, FormData>(openRenewal, {});
  return (
    <form action={action} className="grid max-w-xl gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
      <input type="hidden" name="passId" value={passId} />
      <div>
        <label htmlFor="renew-months" className={label}>Duration</label>
        <select id="renew-months" name="months" defaultValue={String(allowedMonths[0] ?? '')} className={input}>
          {allowedMonths.map((m) => <option key={m} value={m}>{monthsLabel(m)}</option>)}
        </select>
      </div>
      <div>
        <label htmlFor="renew-amount" className={label}>Amount (₦)</label>
        <input id="renew-amount" name="amount" required inputMode="decimal" placeholder="e.g. 15000" className={input} />
      </div>
      <SubmitButton pendingLabel="…">Open renewal</SubmitButton>
      <div className="sm:col-span-3"><Feedback state={state} /></div>
    </form>
  );
}

export function CancelForm({ passId }: { passId: string }) {
  const [state, action] = useActionState<ActionState, FormData>(cancelPass, {});
  return (
    <form action={action} className="flex max-w-xl flex-wrap items-end gap-3">
      <input type="hidden" name="passId" value={passId} />
      <div className="min-w-64 flex-1">
        <label htmlFor="reason" className={label}>Reason</label>
        <input id="reason" name="reason" required maxLength={200} placeholder="e.g. Wrong plate typed" className={input} />
      </div>
      <SubmitButton variant="quiet" pendingLabel="…">Cancel pass</SubmitButton>
      <div className="w-full"><Feedback state={state} /></div>
    </form>
  );
}
