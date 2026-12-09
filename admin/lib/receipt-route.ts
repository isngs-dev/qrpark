import { isId } from './passes-types.ts';

/**
 * PASS-1: a pass's receipt image, downloaded through the portal (the browser
 * never talks to the backend). Written new, in the pattern of lib/csv-route.ts,
 * as a plain function so its guards are tested without a server.
 * `app/receipts/[passId]/route.ts` (GET only) calls it with the session's
 * access cookie. The backend audits every view (PASS_RECEIPT_VIEWED).
 *
 *   - no admin cookie: 401, the backend is not called
 *   - a pass id only (a UUID); anything else is 404, the backend is not called
 *   - only a JPEG or PNG passes, byte for byte, as a stream; always as a
 *     DOWNLOAD (Content-Disposition attachment), never shown inline, with
 *     nosniff, no-store and a CSP that lets nothing run
 *   - a refusal is plain text with the backend's words; nothing is logged
 */

const IMAGE_TYPES = ['image/jpeg', 'image/png'];

const SAFE_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  // The same value next.config.mjs sets for /receipts (RECEIPT_CSP), which wins over the general one.
  'Content-Security-Policy': "default-src 'none'; sandbox; frame-ancestors 'none'",
};

export async function receiptResponse(passId: string, accessCookie: string | undefined, fetchFn: typeof fetch, backend: string): Promise<Response> {
  if (!accessCookie) return refuse(401, 'Your session has ended. Sign in again, then download the receipt.');
  if (!isId(passId)) return refuse(404, 'Unknown pass.');

  let answer: Response;
  try {
    answer = await fetchFn(`${backend}/admin/passes/${passId}/receipt`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessCookie}`, Accept: 'image/jpeg, image/png' },
      cache: 'no-store',
    });
  } catch {
    return refuse(502, 'The backend could not be reached.');
  }
  if (!answer.ok) return refuse(answer.status, await message(answer));

  const type = (answer.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (!IMAGE_TYPES.includes(type)) return refuse(502, 'The backend did not send a JPEG or PNG image.');
  const ext = type === 'image/png' ? 'png' : 'jpg';
  // The backend's file name (receipt-<PLATE>.<ext>) when it is plain; else a plain one. Always an attachment.
  const named = /filename="(receipt-[A-Z0-9]{0,20}\.(?:jpg|png))"/.exec(answer.headers.get('content-disposition') ?? '');
  const filename = named ? named[1] : `receipt.${ext}`;
  return new Response(answer.body, {
    status: 200,
    headers: { ...SAFE_HEADERS, 'Content-Type': type, 'Content-Disposition': `attachment; filename="${filename}"` },
  });
}

function refuse(status: number, text: string): Response {
  return new Response(`${text}\n`, { status, headers: { ...SAFE_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' } });
}

async function message(answer: Response): Promise<string> {
  const text = await answer.text().catch(() => '');
  try {
    const m = (JSON.parse(text) as { message?: unknown }).message;
    if (Array.isArray(m)) return m.join('\n');
    if (typeof m === 'string' && m.trim()) return m;
  } catch {
    // not JSON
  }
  return `The backend refused the receipt (HTTP ${answer.status}).`;
}
