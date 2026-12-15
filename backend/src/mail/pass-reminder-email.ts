import type { MailMessage } from './mail.service';
import { firstNameOf, maskPlate } from '../passes/pass-links';

/**
 * PASS-4: the renewal reminder, 7 days before a pass ends (.evidence/PASS-4-plan.md
 * section 4, as approved). Built from the database when the reminder job sends it.
 * NO amount (there is no price list for passes), NO pay link, NO QR, NO token: the holder
 * renews at the market office. The plate is masked as on the pay page. The subject carries
 * the date only. The NDPA privacy notice is added before go-live (owner, Q10).
 */
const LONG_DAY = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const SHORT_DAY = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric' });

/** A DATE column (a calendar day) -> "Tuesday 22 December 2026" (no comma, as in the plan). */
export function longDay(day: Date): string {
  return LONG_DAY.format(day).replace(',', '');
}

export function passReminderEmail(input: {
  ref: string;
  to: string;
  fromAddress: string;
  market: string;
  contactLine: string | null;
  holderName: string;
  /** pass.plate_norm: letters and digits only, masked here. */
  plateNorm: string;
  /** The pass's last valid day (a Lagos calendar date). */
  endDate: Date;
}): MailMessage {
  const lines = [
    `Hello ${firstNameOf(input.holderName)},`,
    '',
    `Your parking pass for ${maskPlate(input.plateNorm)} ends on ${longDay(input.endDate)}.`,
    'To keep parking without a break, visit the market office to renew before that day.',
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
    subject: `Your parking pass ends on ${SHORT_DAY.format(input.endDate)}`,
    text,
    html,
  };
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}
