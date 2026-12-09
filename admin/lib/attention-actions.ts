'use server';

import { revalidatePath } from 'next/cache';
import { api } from './api';
import { MAX_NOTE } from './attention-types';
import type { ActionState } from './config-actions';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * TRANSFER-1: "Handled off-system" (POST, a Server Action). It records only
 * that an admin settled or refunded the money outside this system, with an
 * optional note; the backend writes the attention columns alone (never a
 * status, amount or method) and audits it. ADMIN at the backend.
 */
export async function markAttentionHandled(_p: ActionState, form: FormData): Promise<ActionState> {
  const id = String(form.get('id') ?? '');
  const note = String(form.get('note') ?? '').trim();
  if (!UUID.test(id)) return { error: 'No such payment.' };
  if (note.length > MAX_NOTE) return { error: `The note is at most ${MAX_NOTE} characters.` };
  const result = await api(`/admin/payments/${id}/attention-handled`, { method: 'POST', body: note ? { note } : {} });
  if (!result.ok) return { error: result.message };
  revalidatePath('/attention');
  return { saved: 'Marked handled off-system. The payment itself is unchanged.' };
}
