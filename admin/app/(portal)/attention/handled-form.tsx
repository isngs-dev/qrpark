'use client';

import { useActionState } from 'react';
import { markAttentionHandled } from '@/lib/attention-actions';
import { MAX_NOTE } from '@/lib/attention-types';
import type { ActionState } from '@/lib/config-actions';
import { Feedback, SubmitButton } from '../settings/form-bits';

/** One row's "Handled off-system" button, with an optional note. */
export function HandledForm({ id }: { id: string }) {
  const [state, action] = useActionState<ActionState, FormData>(markAttentionHandled, {});
  if (state.saved) return <Feedback state={state} />;
  return (
    <form action={action} className="flex min-w-[220px] flex-col gap-1.5">
      <input type="hidden" name="id" value={id} />
      <label className="text-xs text-ink-soft">
        Note (optional)
        <input name="note" maxLength={MAX_NOTE} className="mt-1 block w-full rounded border border-line px-2 py-1 text-sm" placeholder="e.g. refunded in the Monnify dashboard" />
      </label>
      <div><SubmitButton pendingLabel="Saving…" variant="quiet">Handled off-system</SubmitButton></div>
      <Feedback state={state} />
    </form>
  );
}
