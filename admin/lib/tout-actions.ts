'use server';

import { revalidatePath } from 'next/cache';
import { api } from './api';
import type { ActionState } from './config-actions';
import { reasonError, wholeNumber } from './tout-types';

/**
 * TOUT-1: the "Cash (Tout)" writes, Server Actions (POST). Every one is ADMIN at the backend and
 * audited there. None of them touches a payment, a ticket or a pass, and none can stop cash.
 */

const KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const text = (form: FormData, name: string) => String(form.get(name) ?? '');
const seqOf = (form: FormData) => (/^\d{1,6}$/.test(text(form, 'seq')) ? Number(text(form, 'seq')) : null);

function done(saved: string): ActionState {
  revalidatePath('/tout');
  return { saved };
}

/** "Record a new batch from Tout". The key was made when the page was drawn: a double click records one batch. */
export async function recordBatch(_p: ActionState, form: FormData): Promise<ActionState> {
  const size = wholeNumber(text(form, 'size'), 1, 1000);
  if (size === null) return { error: 'The size is a whole number from 1 to 1000.' };
  const idempotencyKey = text(form, 'idempotencyKey');
  if (!KEY.test(idempotencyKey)) return { error: 'Reload the page and try again.' };
  const result = await api<{ seq: number }>('/admin/tout/batches', { method: 'POST', body: { size, idempotencyKey } });
  if (!result.ok) return { error: result.message };
  return done(`Batch ${result.data.seq} recorded: ${size} slots.`);
}

export async function correctSize(_p: ActionState, form: FormData): Promise<ActionState> {
  const seq = seqOf(form);
  const size = wholeNumber(text(form, 'size'), 1, 1000);
  if (seq === null) return { error: 'No such batch.' };
  if (size === null) return { error: 'The size is a whole number from 1 to 1000.' };
  const result = await api(`/admin/tout/batches/${seq}`, { method: 'PATCH', body: { size } });
  if (!result.ok) return { error: result.message };
  return done(`Batch ${seq}: size set to ${size}.`);
}

/** "Cash handed over to Tout" for a batch: the backend keeps the count and the cash at this moment. */
export async function markHandedOver(_p: ActionState, form: FormData): Promise<ActionState> {
  const seq = seqOf(form);
  if (seq === null) return { error: 'No such batch.' };
  const result = await api(`/admin/tout/batches/${seq}/handed-over`, { method: 'POST' });
  if (!result.ok) return { error: result.message };
  return done(`Batch ${seq} marked: cash handed over to Tout.`);
}

export async function undoHandedOver(_p: ActionState, form: FormData): Promise<ActionState> {
  const seq = seqOf(form);
  if (seq === null) return { error: 'No such batch.' };
  const reason = text(form, 'reason');
  const bad = reasonError(reason);
  if (bad) return { error: bad };
  const result = await api(`/admin/tout/batches/${seq}/handed-over/undo`, { method: 'POST', body: { reason: reason.trim() } });
  if (!result.ok) return { error: result.message };
  return done(`Batch ${seq}: the handed-over mark is undone. It stays in the history with your reason.`);
}

/** The settings for the NEXT batch: cap, warning level, include pass cash. */
export async function saveToutSettings(_p: ActionState, form: FormData): Promise<ActionState> {
  const batchSize = wholeNumber(text(form, 'batchSize'), 1, 1000);
  const warnLeft = wholeNumber(text(form, 'warnLeft'), 0, 1000);
  if (batchSize === null) return { error: 'The cap is a whole number from 1 to 1000.' };
  if (warnLeft === null) return { error: 'The warning level is a whole number from 0 to 1000.' };
  const includePassCash = form.get('includePassCash') === 'on';
  const result = await api('/admin/tout/settings', { method: 'PATCH', body: { batchSize, warnLeft, includePassCash } });
  if (!result.ok) return { error: result.message };
  return done('Saved. The cap and "include pass cash" apply from the next batch; the warning level applies now.');
}
