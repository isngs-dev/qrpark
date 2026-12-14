'use client';

import { useActionState } from 'react';
import { sendTestEmail, type ActionState } from '@/lib/passes-actions';
import { Feedback, SubmitButton } from '../form-bits';

/** PASS-2c: one address, one button; a double click posts once (the form is pending). */
export function TestEmailForm() {
  const [state, action] = useActionState<ActionState, FormData>(sendTestEmail, {});
  return (
    <form action={action} className="flex max-w-xl flex-wrap items-end gap-2">
      <div className="min-w-64 flex-1">
        <label htmlFor="test-to" className="block text-xs font-medium text-ink-soft">Send to</label>
        <input id="test-to" name="to" type="email" required maxLength={254} autoComplete="off" placeholder="name@gsds.com.ng" className="mt-1 w-full rounded-md border border-line bg-surface px-3 py-2 text-sm" />
      </div>
      <SubmitButton pendingLabel="Sending…">Send test email</SubmitButton>
      <div className="w-full"><Feedback state={state} /></div>
    </form>
  );
}
