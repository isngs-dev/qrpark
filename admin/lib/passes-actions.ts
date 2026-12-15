'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { api } from './api';
import { koboFromNaira, naira } from './config-types';
import { closeReason, CLOSE_REASON_MAX } from './pass-visits-types';
import {
  RECEIPT_MAX_BYTES,
  isId,
  monthsLabel,
  parseAllowedMonths,
  sizeLabel,
  sniffReceipt,
  type CustomerCategory,
  type DeskPayOpened,
  type PassView,
  type Sticker,
} from './passes-types';

/**
 * PASS-1: the pass writes. Server Actions (POST), never a GET. Written new,
 * in the pattern of lib/config-actions.ts.
 *
 * Every one is ADMIN at the backend, which is the answer that counts, and the
 * backend (and its database) checks every rule again. Nothing here computes an
 * amount: the one conversion is naira to kobo of a figure the admin typed.
 * Nothing here logs anything; a QR token passes through `printSticker` only.
 */

export interface ActionState {
  error?: string;
  saved?: string;
}

const text = (form: FormData, key: string) => String(form.get(key) ?? '').trim();
const AMOUNT_HELP = 'Enter the amount in naira, for example 15000 or 15,000.50.';

function refresh(passId?: string) {
  revalidatePath('/passes');
  if (passId) revalidatePath(`/passes/${passId}`);
}

// ------------------------------------------------------------- pass visits (PASS-3)

/**
 * "Close this visit": a visit left open by a missed exit scan. A reason is
 * required (1 to 200 characters); the backend closes it in one conditional
 * update, audits it with the reason, and refuses a visit already closed.
 * An admin close does not start the 2-minute duplicate window at the gates.
 */
export async function closePassVisit(_p: ActionState, form: FormData): Promise<ActionState> {
  const visitId = text(form, 'visitId');
  const passId = text(form, 'passId');
  if (!isId(visitId) || !isId(passId)) return { error: 'Unknown visit.' };
  const reason = closeReason(text(form, 'reason'));
  if (!reason) return { error: `Give a reason (at most ${CLOSE_REASON_MAX} characters): it is kept in the audit log.` };
  const result = await api(`/admin/pass-visits/${visitId}/close`, { method: 'POST', body: { reason } });
  if (!result.ok) return { error: result.message };
  revalidatePath('/pass-visits');
  refresh(passId);
  return { saved: 'Visit closed. Recorded with your name and reason.' };
}

// ------------------------------------------------------------- customer categories

export async function createCustomerCategory(_p: ActionState, form: FormData): Promise<ActionState> {
  const allowedMonths = parseAllowedMonths(text(form, 'allowedMonths'));
  if (!allowedMonths) return { error: 'Durations: whole months from 1 to 24, separated by commas, for example 1, 3, 6, 12.' };
  const result = await api<CustomerCategory>('/admin/customer-categories', {
    method: 'POST',
    body: { code: text(form, 'code'), name: text(form, 'name'), allowedMonths, receiptRequired: form.get('receiptRequired') === 'on' },
  });
  if (!result.ok) return { error: result.message };
  revalidatePath('/settings/customer-categories');
  return { saved: `Customer category ${result.data.code} added.` };
}

/** Rename, durations, receipt rule, or retire / bring back. The code never changes. */
export async function updateCustomerCategory(_p: ActionState, form: FormData): Promise<ActionState> {
  const id = text(form, 'id');
  if (!isId(id)) return { error: 'Unknown customer category.' };
  const body: { name?: string; allowedMonths?: number[]; receiptRequired?: boolean; isActive?: boolean } = {};
  if (form.has('name')) body.name = text(form, 'name');
  if (form.has('allowedMonths')) {
    const months = parseAllowedMonths(text(form, 'allowedMonths'));
    if (!months) return { error: 'Durations: whole months from 1 to 24, separated by commas, for example 1, 3, 6, 12.' };
    body.allowedMonths = months;
  }
  if (form.has('receiptRequiredSubmitted')) body.receiptRequired = form.get('receiptRequired') === 'on';
  if (form.has('isActiveSubmitted')) body.isActive = form.get('isActive') === 'on';
  const result = await api(`/admin/customer-categories/${id}`, { method: 'PATCH', body });
  if (!result.ok) return { error: result.message };
  revalidatePath('/settings/customer-categories');
  return { saved: 'Customer category updated. Passes already created keep what they were created with.' };
}

// ------------------------------------------------------------- new pass

/** The New pass form: what was typed comes back on a refusal, and a receipt already uploaded is kept. */
export interface NewPassState {
  error?: string;
  values?: Record<string, string>;
  receipt?: { id: string; contentType: string; sizeBytes: number };
}

const PASS_FIELDS = ['holderName', 'phone', 'email', 'plate', 'vehicleCategoryId', 'customerCategoryId', 'months', 'amount'];

export async function createPass(previous: NewPassState, form: FormData): Promise<NewPassState> {
  const values = Object.fromEntries(PASS_FIELDS.map((k) => [k, text(form, k)]));
  let receipt = previous.receipt;
  const refuse = (error: string): NewPassState => ({ error, values, receipt });

  const amountKobo = koboFromNaira(values.amount);
  if (amountKobo === null) return refuse(AMOUNT_HELP);
  if (!/^\d{1,2}$/.test(values.months)) return refuse('Choose a duration.');
  if (!isId(values.vehicleCategoryId)) return refuse('Choose a vehicle type.');
  if (!isId(values.customerCategoryId)) return refuse('Choose a customer category.');

  // A new image replaces one uploaded on an earlier attempt; with none, the earlier one is used.
  const file = form.get('receipt');
  if (file instanceof File && file.size > 0) {
    if (file.size > RECEIPT_MAX_BYTES) return refuse(`The receipt image is ${sizeLabel(file.size)}; at most 5 MB.`);
    const data = new Uint8Array(await file.arrayBuffer());
    const type = sniffReceipt(data);
    if (!type) return refuse('The receipt must be a JPEG or PNG image (a photo or a scan). Other files are refused.');
    const uploaded = await api<{ id: string; contentType: string; sizeBytes: number }>('/admin/pass-receipts', {
      method: 'POST',
      bytes: { data, contentType: type },
    });
    if (!uploaded.ok) return refuse(uploaded.message);
    receipt = uploaded.data;
  }

  const created = await api<PassView>('/admin/passes', {
    method: 'POST',
    body: {
      holderName: values.holderName,
      phone: values.phone,
      email: values.email,
      plate: values.plate,
      vehicleCategoryId: values.vehicleCategoryId,
      customerCategoryId: values.customerCategoryId,
      months: Number(values.months),
      amountKobo,
      ...(receipt ? { receiptFileId: receipt.id } : {}),
    },
  });
  if (!created.ok) return { error: created.message, values, receipt };
  refresh();
  redirect(`/passes/${created.data.id}`);
}

// ------------------------------------------------------------- one pass

export async function setPeriodAmount(_p: ActionState, form: FormData): Promise<ActionState> {
  const passId = text(form, 'passId');
  const periodId = text(form, 'periodId');
  if (!isId(passId) || !isId(periodId)) return { error: 'Unknown pass.' };
  const amountKobo = koboFromNaira(text(form, 'amount'));
  if (amountKobo === null) return { error: AMOUNT_HELP };
  const result = await api(`/admin/passes/${passId}/periods/${periodId}`, { method: 'PATCH', body: { amountKobo } });
  if (!result.ok) return { error: result.message };
  refresh(passId);
  return { saved: `Amount set to ${naira(amountKobo)}.` };
}

/**
 * "Confirm ₦N cash received". The idempotency key was made when the page was
 * drawn, so a double click sends the same key twice and the backend records
 * one payment.
 */
export async function confirmPassCash(_p: ActionState, form: FormData): Promise<ActionState> {
  const passId = text(form, 'passId');
  const periodId = text(form, 'periodId');
  const idempotencyKey = text(form, 'idempotencyKey');
  if (!isId(passId) || !isId(periodId)) return { error: 'Unknown pass.' };
  const result = await api<{ created: boolean; pass: PassView }>(`/admin/passes/${passId}/periods/${periodId}/cash`, {
    method: 'POST',
    body: { idempotencyKey },
  });
  if (!result.ok) return { error: result.message };
  refresh(passId);
  // The page drops its cash form once the period is paid: it shows what was recorded instead.
  const period = result.data.pass.periods.find((x) => x.id === periodId);
  redirect(`/passes/${passId}?cash=${period?.seq ?? 0}${result.data.created ? '' : '&again=1'}`);
}

export async function openRenewal(_p: ActionState, form: FormData): Promise<ActionState> {
  const passId = text(form, 'passId');
  if (!isId(passId)) return { error: 'Unknown pass.' };
  const months = text(form, 'months');
  if (!/^\d{1,2}$/.test(months)) return { error: 'Choose a duration.' };
  const amountKobo = koboFromNaira(text(form, 'amount'));
  if (amountKobo === null) return { error: AMOUNT_HELP };
  const result = await api(`/admin/passes/${passId}/renewals`, { method: 'POST', body: { months: Number(months), amountKobo } });
  if (!result.ok) return { error: result.message };
  refresh(passId);
  return { saved: `Renewal for ${monthsLabel(Number(months))} at ${naira(amountKobo)} is waiting for payment. Its dates are set when it is paid.` };
}

/**
 * PASS-2: "Send payment link" (or "Send a new link", which replaces the live
 * one). The backend makes the link, emails it, and answers what the mail
 * service said; the token is never in its answer.
 */
export async function sendPayLink(_p: ActionState, form: FormData): Promise<ActionState> {
  const passId = text(form, 'passId');
  const periodId = text(form, 'periodId');
  if (!isId(passId) || !isId(periodId)) return { error: 'Unknown pass.' };
  const result = await api<{ pass: PassView; email: { status: 'ACCEPTED' | 'FAILED'; message: string } }>(
    `/admin/passes/${passId}/periods/${periodId}/link`,
    { method: 'POST' },
  );
  if (!result.ok) return { error: result.message };
  refresh(passId);
  return result.data.email.status === 'ACCEPTED' ? { saved: 'Payment link emailed. It works for 24 hours.' } : { error: result.data.email.message };
}

/** PASS-2: "Revoke link": the live link (an expired one too) stops at once. Audited, with the optional note. */
export async function revokePayLink(_p: ActionState, form: FormData): Promise<ActionState> {
  const passId = text(form, 'passId');
  const periodId = text(form, 'periodId');
  if (!isId(passId) || !isId(periodId)) return { error: 'Unknown pass.' };
  const note = text(form, 'note');
  const result = await api(`/admin/passes/${passId}/periods/${periodId}/link/revoke`, { method: 'POST', body: note ? { note } : {} });
  if (!result.ok) return { error: result.message };
  refresh(passId);
  return { saved: 'Link revoked: it no longer opens anything. The amount can be changed if no payment was ever started.' };
}

/** PASS-2b: "Send receipt again" (the receipt FAILED, bounced, was dropped, not sent, or got no answer). Audited by the backend. */
export async function resendReceipt(_p: ActionState, form: FormData): Promise<ActionState> {
  const passId = text(form, 'passId');
  const periodId = text(form, 'periodId');
  if (!isId(passId) || !isId(periodId)) return { error: 'Unknown pass.' };
  const result = await api(`/admin/passes/${passId}/periods/${periodId}/receipt-email`, { method: 'POST', body: {} });
  if (!result.ok) return { error: result.message };
  refresh(passId);
  return { saved: 'Receipt email queued again.' };
}

export async function cancelPass(_p: ActionState, form: FormData): Promise<ActionState> {
  const passId = text(form, 'passId');
  if (!isId(passId)) return { error: 'Unknown pass.' };
  const result = await api(`/admin/passes/${passId}/cancel`, { method: 'POST', body: { reason: text(form, 'reason') } });
  if (!result.ok) return { error: result.message };
  refresh(passId);
  return { saved: 'Pass cancelled. The plate is free again.' };
}

/**
 * One sticker print: the backend counts it and audits it (never the token).
 * The answer goes straight to the print page's state, which drops the token
 * once the sticker is printed or the page is closed. It is never put in a URL,
 * a cookie, browser storage or a log, and its backend answer is no-store.
 */
export async function printSticker(passId: string): Promise<{ ok: true; sticker: Sticker } | { ok: false; error: string }> {
  if (!isId(passId)) return { ok: false, error: 'Unknown pass.' };
  const result = await api<Sticker>(`/admin/passes/${passId}/sticker`, { method: 'POST' });
  if (!result.ok) return { ok: false, error: result.message };
  revalidatePath(`/passes/${passId}`);
  return { ok: true, sticker: result.data };
}

// ------------------------------------------------------------- pay at the desk (PASS-2c)

/**
 * "Pay by card or bank transfer now": one pay link, shown at the desk (never
 * emailed), and one checkout with the server's gateway. The key comes with
 * the page, so a double click opens one checkout; a second answer for the
 * same key carries no token. The answer goes straight to the panel's state,
 * like printSticker's: the token is never put in a URL, a cookie, browser
 * storage or a log, and the backend answer is no-store.
 */
export async function payNow(
  passId: string,
  periodId: string,
  idempotencyKey: string,
): Promise<{ ok: true; opened: DeskPayOpened } | { ok: false; error: string }> {
  if (!isId(passId) || !isId(periodId) || !isId(idempotencyKey)) return { ok: false, error: 'Unknown pass.' };
  const result = await api<DeskPayOpened>(`/admin/passes/${passId}/periods/${periodId}/pay-now`, { method: 'POST', body: { idempotencyKey } });
  if (!result.ok) return { ok: false, error: result.message };
  revalidatePath(`/passes/${passId}`);
  const { token, payUrl, checkoutUrl, provider, amountKobo, expiresAt, state, message } = result.data;
  return { ok: true, opened: { token, payUrl, checkoutUrl, provider, amountKobo, expiresAt, state, message } };
}

/** "Check payment now": asks the gateway once (at most every 10 seconds); only its answer changes anything. */
export async function checkPaymentNow(passId: string, periodId: string): Promise<{ ok: boolean; message: string }> {
  if (!isId(passId) || !isId(periodId)) return { ok: false, message: 'Unknown pass.' };
  const result = await api<{ queued: boolean; message: string }>(`/admin/passes/${passId}/periods/${periodId}/check-payment`, { method: 'POST' });
  if (!result.ok) return { ok: false, message: result.message };
  revalidatePath(`/passes/${passId}`);
  return { ok: true, message: result.data.message };
}

/**
 * "Stop this checkout" (after the confirmation): the backend asks the gateway
 * first. Paid -> the period is PAID; no answer -> nothing changes; unpaid ->
 * the payment ends and its link stops. Audited, with the optional note.
 */
export async function stopCheckout(passId: string, periodId: string, note: string): Promise<{ ok: boolean; result?: 'PAID' | 'STOPPED'; message: string }> {
  if (!isId(passId) || !isId(periodId)) return { ok: false, message: 'Unknown pass.' };
  const clean = note.trim().slice(0, 200);
  const result = await api<{ result: 'PAID' | 'STOPPED'; message: string }>(`/admin/passes/${passId}/periods/${periodId}/checkout/stop`, {
    method: 'POST',
    body: clean ? { note: clean } : {},
  });
  if (!result.ok) return { ok: false, message: result.message };
  refresh(passId);
  return { ok: true, result: result.data.result, message: result.data.message };
}

/**
 * PASS-2c: "Send test email" (Settings). The backend decides who it may go
 * to, counts it, sends ONE fixed message and audits it. Its answer is said
 * as it is: sent (accepted), refused, or off.
 */
export async function sendTestEmail(_p: ActionState, form: FormData): Promise<ActionState> {
  const to = text(form, 'to');
  if (!to) return { error: 'Type the address to send to.' };
  // PASS-4: TEST (the fixed message) or REMINDER (the reminder text with sample data); the backend checks it.
  const sample = text(form, 'sample') === 'REMINDER' ? 'REMINDER' : 'TEST';
  const result = await api<{ result: 'sent' | 'refused' | 'off'; message: string }>('/admin/mail/test', { method: 'POST', body: { to, sample } });
  if (!result.ok) return { error: result.message };
  revalidatePath('/settings/email');
  return result.data.result === 'sent' ? { saved: result.data.message } : { error: result.data.message };
}
