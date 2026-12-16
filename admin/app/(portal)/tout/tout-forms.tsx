'use client';

import { useActionState } from 'react';
import type { ActionState } from '@/lib/config-actions';
import { correctSize, markHandedOver, recordBatch, saveToutSettings, undoHandedOver } from '@/lib/tout-actions';
import { FIRST_BATCH_CONFIRM, MAX_REASON } from '@/lib/tout-types';
import { Feedback, SubmitButton } from '../settings/form-bits';

/** TOUT-1 forms. Each posts once; the backend audits it. None of them can stop or change a cash payment. */

const input = 'mt-1 block w-full rounded-md border border-line px-3 py-2 text-sm';

/**
 * TOUT-3: the first batch starts the counting at its moment: the form says so and asks first
 * (owner's answer 3, 2026-12-16). Later batches record at once, as before.
 */
export function RecordBatchForm({ size, idempotencyKey, first = false }: { size: number; idempotencyKey: string; first?: boolean }) {
  const [state, action] = useActionState<ActionState, FormData>(recordBatch, {});
  return (
    <form
      action={action}
      onSubmit={(e) => {
        if (first && !window.confirm(`Record the first batch from Tout? ${FIRST_BATCH_CONFIRM}`)) e.preventDefault();
      }}
      className="flex flex-wrap items-end gap-3"
    >
      {first ? <p className="basis-full text-xs font-medium text-ink">{FIRST_BATCH_CONFIRM}</p> : null}
      <input type="hidden" name="idempotencyKey" value={idempotencyKey} />
      <label className="text-xs font-medium text-ink-soft">
        Slots in this batch
        <input name="size" defaultValue={size} inputMode="numeric" className={`${input} w-28`} />
      </label>
      <SubmitButton pendingLabel="Recording…">Record a new batch from Tout</SubmitButton>
      <div className="basis-full"><Feedback state={state} /></div>
    </form>
  );
}

export function CorrectSizeForm({ seq, size }: { seq: number; size: number }) {
  const [state, action] = useActionState<ActionState, FormData>(correctSize, {});
  return (
    <form action={action} className="flex flex-wrap items-end gap-2">
      <input type="hidden" name="seq" value={seq} />
      <label className="text-xs text-ink-soft">
        Correct the size
        <input name="size" defaultValue={size} inputMode="numeric" className={`${input} w-24`} />
      </label>
      <SubmitButton pendingLabel="Saving…" variant="quiet">Save size</SubmitButton>
      <div className="basis-full"><Feedback state={state} /></div>
    </form>
  );
}

export function MarkHandedOverForm({ seq }: { seq: number }) {
  const [state, action] = useActionState<ActionState, FormData>(markHandedOver, {});
  return (
    <form action={action} className="flex flex-col gap-1.5">
      <input type="hidden" name="seq" value={seq} />
      <div><SubmitButton pendingLabel="Marking…" variant="quiet">Mark cash handed over to Tout</SubmitButton></div>
      <Feedback state={state} />
    </form>
  );
}

export function UndoHandedOverForm({ seq }: { seq: number }) {
  const [state, action] = useActionState<ActionState, FormData>(undoHandedOver, {});
  return (
    <form action={action} className="flex min-w-[240px] flex-col gap-1.5">
      <input type="hidden" name="seq" value={seq} />
      <label className="text-xs text-ink-soft">
        Reason for undoing the mark (required)
        <input name="reason" required minLength={3} maxLength={MAX_REASON} className={input} placeholder="e.g. marked the wrong batch" />
      </label>
      <div><SubmitButton pendingLabel="Undoing…" variant="quiet">Undo the mark</SubmitButton></div>
      <Feedback state={state} />
    </form>
  );
}

/** TOUT-3: no pass-cash setting (pass cash is never counted for Tout). */
export function ToutSettingsForm({ batchSize, warnLeft }: { batchSize: number; warnLeft: number }) {
  const [state, action] = useActionState<ActionState, FormData>(saveToutSettings, {});
  return (
    <form action={action} className="flex flex-col gap-3">
      <div className="flex flex-wrap gap-4">
        <label className="text-xs font-medium text-ink-soft">
          Cap for the next batch
          <input name="batchSize" defaultValue={batchSize} inputMode="numeric" className={`${input} w-28`} />
        </label>
        <label className="text-xs font-medium text-ink-soft">
          Warn when this many slots are left
          <input name="warnLeft" defaultValue={warnLeft} inputMode="numeric" className={`${input} w-28`} />
        </label>
      </div>
      <div><SubmitButton pendingLabel="Saving…">Save settings</SubmitButton></div>
      <Feedback state={state} />
    </form>
  );
}
