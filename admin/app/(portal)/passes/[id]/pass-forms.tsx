'use client';

import { useActionState } from 'react';
import { cancelPass, confirmPassCash, openRenewal, setPeriodAmount, type ActionState } from '@/lib/passes-actions';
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
      <p className="text-xs text-ink-soft">Possible until a payment exists for this period. Every change is audited.</p>
      <Feedback state={state} />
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
