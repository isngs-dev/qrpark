'use server';

import { revalidatePath } from 'next/cache';
import { api } from './api';
import type { ActionState } from './config-actions';
import type { Gate, Settings } from './config-types';
import { terminalSaved } from './terminal-types';

/**
 * TERM-1: the card terminal's settings. Server Actions (POST), each sending
 * only its own field, so saving one thing never changes another. The backend
 * checks and audits every one. Written new.
 */

const text = (form: FormData, key: string) => String(form.get(key) ?? '').trim();

export async function setTerminalSwitch(_p: ActionState, form: FormData): Promise<ActionState> {
  const enabled = text(form, 'enabled');
  if (enabled !== 'on' && enabled !== 'off') return { error: 'Choose on or off.' };
  const result = await api<Settings>('/admin/settings', { method: 'PATCH', body: { terminalPaymentsEnabled: enabled === 'on' } });
  if (!result.ok) return { error: result.message };
  revalidatePath('/settings/terminal');
  return result.data.terminalPaymentsEnabled
    ? { saved: 'Card on terminal is ON. A booth with a card terminal can offer it now.' }
    : { saved: 'Card on terminal is OFF. No new ones start; a payment already sent is still checked.' };
}

export async function saveCustomerCode(_p: ActionState, form: FormData): Promise<ActionState> {
  const code = text(form, 'terminalCustomerCode');
  const result = await api<Settings>('/admin/settings', { method: 'PATCH', body: { terminalCustomerCode: code === '' ? null : code } });
  if (!result.ok) return { error: result.message };
  revalidatePath('/settings/terminal');
  return { saved: code === '' ? 'Customer code removed.' : 'Customer code saved.' };
}

/** Set or remove (empty) one booth's terminal. The backend asks Paystack about it before saving. */
export async function setBoothTerminal(_p: ActionState, form: FormData): Promise<ActionState> {
  const id = text(form, 'id');
  const cardTerminalId = text(form, 'cardTerminalId') || null;
  const result = await api<Gate & { cardTerminalStatus?: string | null }>(`/admin/gates/${id}`, { method: 'PATCH', body: { cardTerminalId } });
  if (!result.ok) return { error: `${text(form, 'code')}: ${result.message}` };
  revalidatePath('/settings/locations');
  return { saved: terminalSaved(result.data.code, result.data) };
}
