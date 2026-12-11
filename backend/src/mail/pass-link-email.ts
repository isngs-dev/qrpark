import type { MailMessage } from './mail.service';
import { firstNameOf, nairaText } from '../passes/pass-links';

/**
 * PASS-2: the payment link email (.evidence/PASS-2-plan.md section 8, as
 * approved). Plain and short. The sender name is the market (the site's
 * receipt organisation name, else its display name), never "E-Parking".
 * The subject carries no name, plate, amount or token. The QR is never in it.
 * The NDPA privacy notice is added before go-live (owner, Q10).
 */
export function passLinkEmail(input: {
  ref: string;
  to: string;
  fromAddress: string;
  market: string;
  contactLine: string | null;
  holderName: string;
  plate: string;
  amountKobo: number;
  months: number;
  link: string;
}): MailMessage {
  const amount = nairaText(input.amountKobo);
  const period = `${input.months} month${input.months === 1 ? '' : 's'}`;
  const lines = [
    `Hello ${firstNameOf(input.holderName)},`,
    '',
    `Your parking pass for vehicle ${input.plate} is ready to pay.`,
    '',
    `Amount: ${amount}`,
    `Period: ${period}, starting the day your payment is confirmed.`,
    '',
    'Pay by card or bank transfer here:',
    input.link,
    '',
    'This link works for 24 hours and can only be used for this payment. If it',
    'expires, ask the market office for a new one. Do not forward it.',
    '',
    'After payment, collect your sticker at the market office.',
    '',
    input.market,
    ...(input.contactLine ? [input.contactLine] : []),
  ];
  const text = lines.join('\n');
  // The same words as the text, one paragraph per blank-line block; the link as a link.
  const paragraphs = text.split('\n\n').map((block) =>
    block
      .split('\n')
      .map((line) => (line === input.link ? `<a href="${escapeHtml(line)}">${escapeHtml(line)}</a>` : escapeHtml(line)))
      .join('<br>'),
  );
  const html =
    '<!doctype html><html><body style="font-family:sans-serif;font-size:15px;line-height:1.5">' +
    paragraphs.map((p) => `<p>${p}</p>`).join('') +
    '</body></html>';
  return {
    ref: input.ref,
    to: input.to,
    fromAddress: input.fromAddress,
    fromName: input.market,
    subject: `Your parking pass payment link — ${input.market}`,
    text,
    html,
  };
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}
