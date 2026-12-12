import type { MailMessage } from './mail.service';
import { firstNameOf, nairaText } from '../passes/pass-links';

/**
 * PASS-2b: the pass receipt email (.evidence/PASS-2-plan.md section 8, as
 * approved). Built from the database when the "mail" queue sends it. Never
 * the QR or a link token. The subject carries no name, plate, amount or
 * token. The NDPA privacy notice is added before go-live (owner, Q10).
 */
const LAGOS_TIME = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Africa/Lagos', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
});
const DAY = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' });

/** "2026-12-11T13:05:00Z" -> "11 Dec 2026, 14:05" (Lagos). */
export function lagosTime(at: Date): string {
  return LAGOS_TIME.format(at);
}

/** A DATE column (a calendar day) -> "11 Dec 2026". */
export function calendarDay(day: Date): string {
  return DAY.format(day);
}

export function passReceiptEmail(input: {
  ref: string;
  to: string;
  fromAddress: string;
  market: string;
  contactLine: string | null;
  holderName: string;
  plate: string;
  amountKobo: number;
  method: 'CARD' | 'TRANSFER';
  paidAt: Date;
  reference: string;
  startDate: Date;
  endDate: Date;
}): MailMessage {
  const lines = [
    `Hello ${firstNameOf(input.holderName)},`,
    '',
    'We have received your payment. Thank you.',
    '',
    `Vehicle: ${input.plate}`,
    `Amount paid: ${nairaText(input.amountKobo)}`,
    `Paid by: ${input.method === 'CARD' ? 'card' : 'bank transfer'}, ${lagosTime(input.paidAt)}`,
    `Reference: ${input.reference}`,
    `Pass valid: ${calendarDay(input.startDate)} to ${calendarDay(input.endDate)}`,
    '',
    'If you do not have your sticker yet, collect it at the market office.',
    '',
    input.market,
    ...(input.contactLine ? [input.contactLine] : []),
  ];
  const text = lines.join('\n');
  const html =
    '<!doctype html><html><body style="font-family:sans-serif;font-size:15px;line-height:1.5">' +
    text
      .split('\n\n')
      .map((block) => `<p>${block.split('\n').map(escapeHtml).join('<br>')}</p>`)
      .join('') +
    '</body></html>';
  return {
    ref: input.ref,
    to: input.to,
    fromAddress: input.fromAddress,
    fromName: input.market,
    subject: `Your parking pass receipt — ${input.market}`,
    text,
    html,
  };
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}
