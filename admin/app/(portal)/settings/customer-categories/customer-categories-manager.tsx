'use client';

import { useActionState } from 'react';
import { createCustomerCategory, updateCustomerCategory, type ActionState } from '@/lib/passes-actions';
import type { CustomerCategory } from '@/lib/passes-types';
import { Card, Feedback, Field, SubmitButton } from '../form-bits';

/**
 * PASS-1: customer categories for passes (shop owner, taxi, regular user...).
 * Written new, in the pattern of categories-manager.tsx. Each has the
 * durations a pass may be sold for and whether a receipt image is required.
 * A change applies to passes created after it; the code never changes.
 */
export function CustomerCategoriesManager({ categories }: { categories: CustomerCategory[] }) {
  const [createState, create] = useActionState<ActionState, FormData>(createCustomerCategory, {});
  const [editState, edit] = useActionState<ActionState, FormData>(updateCustomerCategory, {});

  return (
    <>
      <Card
        title="Customer categories"
        description="The durations a pass can be sold for, in months, and whether the holder must show a receipt (shop owners do). Passes already created keep what they were created with."
      >
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-sm">
            <thead className="text-left text-xs uppercase text-ink-soft">
              <tr>
                <th className="px-2 pb-2 whitespace-nowrap">Code</th>
                <th className="px-2 pb-2 whitespace-nowrap">Name</th>
                <th className="px-2 pb-2 whitespace-nowrap">Durations (months)</th>
                <th className="px-2 pb-2 whitespace-nowrap">Receipt</th>
                <th className="px-2 pb-2 whitespace-nowrap">Status</th>
                <th className="px-2 pb-2 whitespace-nowrap" />
              </tr>
            </thead>
            <tbody>
              {categories.map((c) => (
                <tr key={c.id} className="border-t border-line-soft align-middle">
                  <td className="whitespace-nowrap px-2 py-2 font-mono text-xs">{c.code}</td>
                  <td className="whitespace-nowrap px-2 py-2">
                    <form action={edit} className="flex items-center gap-2">
                      <input type="hidden" name="id" value={c.id} />
                      <input key={c.name} name="name" aria-label={`Name of ${c.code}`} defaultValue={c.name} className="w-40 rounded border border-line px-2 py-1 text-sm" />
                      <SubmitButton variant="quiet" pendingLabel="…">Rename</SubmitButton>
                    </form>
                  </td>
                  <td className="whitespace-nowrap px-2 py-2">
                    <form action={edit} className="flex items-center gap-2">
                      <input type="hidden" name="id" value={c.id} />
                      <input key={c.allowedMonths.join()} name="allowedMonths" aria-label={`Durations of ${c.code}`} defaultValue={c.allowedMonths.join(', ')} className="w-32 rounded border border-line px-2 py-1 text-sm" />
                      <SubmitButton variant="quiet" pendingLabel="…">Set</SubmitButton>
                    </form>
                  </td>
                  <td className="whitespace-nowrap px-2 py-2">
                    <form action={edit} className="flex items-center gap-2">
                      <input type="hidden" name="id" value={c.id} />
                      <input type="hidden" name="receiptRequiredSubmitted" value="1" />
                      {c.receiptRequired ? null : <input type="hidden" name="receiptRequired" value="on" />}
                      <span className={c.receiptRequired ? 'font-medium' : 'text-ink-soft'}>{c.receiptRequired ? 'required' : 'not needed'}</span>
                      <SubmitButton variant="quiet" pendingLabel="…">{c.receiptRequired ? 'Stop requiring' : 'Require'}</SubmitButton>
                    </form>
                  </td>
                  <td className="whitespace-nowrap px-2 py-2">
                    <span className={c.isActive ? 'text-good' : 'text-ink-soft'}>{c.isActive ? 'offered' : 'retired'}</span>
                  </td>
                  <td className="whitespace-nowrap px-2 py-2 text-right">
                    <form action={edit}>
                      <input type="hidden" name="id" value={c.id} />
                      <input type="hidden" name="isActiveSubmitted" value="1" />
                      {c.isActive ? null : <input type="hidden" name="isActive" value="on" />}
                      <SubmitButton variant="quiet" pendingLabel="…">{c.isActive ? 'Retire' : 'Bring back'}</SubmitButton>
                    </form>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="mt-3"><Feedback state={editState} /></div>
      </Card>

      <Card title="Add a customer category" description="The code is upper case, A–Z, 0–9 and underscore, starting with a letter. It cannot be changed later.">
        <form action={create} className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="Code" name="code" required hint="e.g. MARKET_STAFF" />
            <Field label="Name" name="name" required hint="e.g. Market staff" />
            <Field label="Durations (months)" name="allowedMonths" required hint="e.g. 1, 3, 6, 12 (1 to 24)" />
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="receiptRequired" /> A receipt image is required to create the pass
          </label>
          <Feedback state={createState} />
          <SubmitButton>Add customer category</SubmitButton>
        </form>
      </Card>
    </>
  );
}
