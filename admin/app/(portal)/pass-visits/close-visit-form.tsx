'use client';

import { useActionState } from 'react';
import { closePassVisit, type ActionState } from '@/lib/passes-actions';
import { CLOSE_REASON_MAX } from '@/lib/pass-visits-types';
import { Feedback, SubmitButton } from '../settings/form-bits';

/**
 * PASS-3: "Close this visit", on the Visits page and the pass page. Written
 * new, in the pattern of the pass page's Cancel form. A reason is required;
 * the backend checks it again, closes the visit once and audits it.
 */
export function CloseVisitForm({ visitId, passId, compact }: { visitId: string; passId: string; compact?: boolean }) {
  const [state, action] = useActionState<ActionState, FormData>(closePassVisit, {});
  if (state.saved) return <Feedback state={state} />;
  const form = (
    <form action={action} className="flex max-w-xl flex-wrap items-end gap-2 whitespace-normal">
      <input type="hidden" name="visitId" value={visitId} />
      <input type="hidden" name="passId" value={passId} />
      <div className="min-w-56 flex-1">
        <label htmlFor={`reason-${visitId}`} className="block text-xs font-medium text-ink-soft">Reason (required, kept in the audit log)</label>
        <input
          id={`reason-${visitId}`}
          name="reason"
          required
          maxLength={CLOSE_REASON_MAX}
          placeholder="e.g. Exit scan missed at closing time"
          className="mt-1 w-full rounded-md border border-line bg-surface px-3 py-1.5 text-sm"
        />
      </div>
      <SubmitButton variant="quiet" pendingLabel="…">Close this visit</SubmitButton>
      <div className="w-full"><Feedback state={state} /></div>
    </form>
  );
  if (!compact) return form;
  return (
    <details className="text-sm">
      <summary className="cursor-pointer text-accent underline-offset-2 hover:underline">Close this visit</summary>
      <div className="mt-2">{form}</div>
    </details>
  );
}
