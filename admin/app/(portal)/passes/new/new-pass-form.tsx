'use client';

import { useActionState, useEffect, useState } from 'react';
import { naira } from '@/lib/config-types';
import { createPass, type NewPassState } from '@/lib/passes-actions';
import { RECEIPT_MAX_BYTES, monthsLabel, sizeLabel, type CustomerCategory } from '@/lib/passes-types';
import { Card, SubmitButton } from '../../settings/form-bits';

/**
 * PASS-1: the New pass form. Written new.
 *
 * The durations follow the customer category. A category that needs a receipt
 * shows the upload, and Create stays disabled until an image is chosen (or one
 * was uploaded on an earlier attempt). The amount is typed in naira and sent
 * as text; the server converts it to kobo by digits. On a refusal, what was
 * typed comes back.
 */
export function NewPassForm({
  vehicles,
  customers,
  minAmountKobo,
}: {
  vehicles: Array<{ id: string; name: string }>;
  customers: CustomerCategory[];
  minAmountKobo: number | null;
}) {
  const [state, action] = useActionState<NewPassState, FormData>(createPass, {});
  const v = state.values ?? {};
  const [customerId, setCustomerId] = useState(v.customerCategoryId ?? '');
  const [file, setFile] = useState<{ name: string; size: number } | null>(null);
  // Each answer remounts the form, which empties the file field: forget the chosen file with it.
  useEffect(() => setFile(null), [state]);
  const customer = customers.find((c) => c.id === customerId) ?? null;
  const tooBig = file !== null && file.size > RECEIPT_MAX_BYTES;
  const needsReceipt = customer?.receiptRequired === true;
  const receiptReady = (file !== null && !tooBig) || state.receipt !== undefined;
  const blocked = customer === null || (needsReceipt && !receiptReady) || tooBig;

  const input = 'mt-1 w-full rounded-md border border-line bg-surface px-3 py-2 text-sm';
  const label = 'block text-xs font-medium text-ink-soft';

  return (
    // Remount on each answer so the typed values come back (React resets a form after its action).
    <form key={JSON.stringify(state)} action={action} className="max-w-3xl space-y-5">
      <Card title="Holder" description="Phone and email are for admins only; operators see the name, category, plate, vehicle and valid-until date.">
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="holderName" className={label}>Name</label>
            <input id="holderName" name="holderName" defaultValue={v.holderName} required maxLength={100} className={input} />
          </div>
          <div>
            <label htmlFor="phone" className={label}>Phone</label>
            <input id="phone" name="phone" defaultValue={v.phone} required inputMode="tel" placeholder="e.g. 0801 234 5678" className={input} />
          </div>
          <div>
            <label htmlFor="email" className={label}>Email</label>
            <input id="email" name="email" type="email" defaultValue={v.email} required className={input} />
            <p className="mt-1 text-xs text-ink-soft">For the payment link and receipt later (PASS-2). Nothing is sent now.</p>
          </div>
        </div>
      </Card>

      <Card title="Vehicle">
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="plate" className={label}>Plate</label>
            <input id="plate" name="plate" defaultValue={v.plate} required maxLength={20} placeholder="e.g. ABC 123 XY" className={`${input} font-mono uppercase`} />
            <p className="mt-1 text-xs text-ink-soft">Spaces, dashes and case do not matter when plates are compared.</p>
          </div>
          <div>
            <label htmlFor="vehicleCategoryId" className={label}>Vehicle type</label>
            <select id="vehicleCategoryId" name="vehicleCategoryId" defaultValue={v.vehicleCategoryId ?? ''} required className={input}>
              <option value="" disabled>Choose…</option>
              {vehicles.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
            </select>
          </div>
        </div>
      </Card>

      <Card title="Pass" description="The duration choices are the customer category's.">
        <div className="grid gap-4 sm:grid-cols-3">
          <div>
            <label htmlFor="customerCategoryId" className={label}>Customer category</label>
            <select
              id="customerCategoryId"
              name="customerCategoryId"
              value={customerId}
              onChange={(e) => setCustomerId(e.target.value)}
              required
              className={input}
            >
              <option value="" disabled>Choose…</option>
              {customers.map((c) => <option key={c.id} value={c.id}>{c.name}{c.receiptRequired ? ' (receipt needed)' : ''}</option>)}
            </select>
          </div>
          <div>
            <label htmlFor="months" className={label}>Duration</label>
            <select key={customerId} id="months" name="months" defaultValue={customer?.allowedMonths.includes(Number(v.months)) ? v.months : String(customer?.allowedMonths[0] ?? '')} required disabled={!customer} className={input}>
              {customer ? customer.allowedMonths.map((m) => <option key={m} value={m}>{monthsLabel(m)}</option>) : <option value="">Choose a category first</option>}
            </select>
          </div>
          <div>
            <label htmlFor="amount" className={label}>Amount (₦)</label>
            <input id="amount" name="amount" defaultValue={v.amount} required inputMode="decimal" placeholder="e.g. 15000" className={input} />
            <p className="mt-1 text-xs text-ink-soft">
              {minAmountKobo === null ? 'Typed by you for this pass.' : `At least ${naira(minAmountKobo)} (the minimum amount setting).`}
            </p>
          </div>
        </div>

        {needsReceipt ? (
          <div className="mt-5 rounded-md border border-line bg-surface-sunk p-4">
            <label htmlFor="receipt" className={label}>Receipt image (needed for {customer?.name})</label>
            <input
              id="receipt"
              name="receipt"
              type="file"
              accept="image/jpeg,image/png"
              onChange={(e) => {
                const f = e.target.files?.[0];
                setFile(f ? { name: f.name, size: f.size } : null);
              }}
              className="mt-1 block text-sm"
            />
            <p className="mt-1 text-xs text-ink-soft">A JPEG or PNG photo or scan, at most 5 MB. Kept as it is, privately; only admins can download it.</p>
            {tooBig ? <p role="alert" className="mt-1 text-xs text-bad">This image is {sizeLabel(file.size)}; at most 5 MB.</p> : null}
            {state.receipt && file === null ? (
              <p className="mt-1 text-xs text-good">
                Uploaded on the last attempt ({state.receipt.contentType === 'image/png' ? 'PNG' : 'JPEG'}, {sizeLabel(state.receipt.sizeBytes)}). Choose another file only to replace it.
              </p>
            ) : null}
          </div>
        ) : null}
      </Card>

      {state.error ? (
        <p role="alert" className="rounded-md bg-bad-wash px-3 py-2 text-sm whitespace-pre-line text-bad">{state.error}</p>
      ) : null}
      <div className="flex items-center gap-3">
        <SubmitButton pendingLabel="Creating…" disabled={blocked}>Create pass</SubmitButton>
        {needsReceipt && !receiptReady ? <span className="text-xs text-ink-soft">Choose the receipt image first.</span> : null}
      </div>
    </form>
  );
}
