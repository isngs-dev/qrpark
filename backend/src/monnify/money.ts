/**
 * PAY-2: kobo <-> naira for Monnify, exactly. Written new.
 *
 * We hold every amount as integer kobo (CLAUDE.md, Money). Monnify takes and
 * returns NAIRA with a decimal point ("amount": 1500.00 in, "amountPaid":
 * "1500.00" out). The conversion happens here, at the edge, and nowhere else,
 * with integer arithmetic only (BigInt): no floating point touches a value.
 */

/** A naira amount as Monnify reads it: digits, optionally a point and one or two digits. No sign, no exponent. */
const NAIRA = /^(0|[1-9]\d*)(?:\.(\d{1,2}))?$/;

/**
 * The JSON number literal for [kobo] in naira, always with two decimals:
 * 1 -> "0.01", 99 -> "0.99", 100 -> "1.00", 150000 -> "1500.00".
 * Throws for anything that is not a non-negative safe integer.
 */
export function koboToNairaLiteral(kobo: number): string {
  if (!Number.isSafeInteger(kobo) || kobo < 0) throw new Error('kobo must be a non-negative safe integer');
  const k = BigInt(kobo);
  return `${k / 100n}.${(k % 100n).toString().padStart(2, '0')}`;
}

/**
 * Monnify's naira amount back to integer kobo, or null when it is not an
 * exact naira amount we can read: "1500.00" -> 150000, "0.01" -> 1. A JSON
 * number is accepted only when its own shortest decimal text is such an
 * amount (1500 or 1500.5, never 1e3 or 1500.005); anything else, a negative,
 * a third decimal or a value past the safe-integer range, is null and can
 * never match an amount.
 */
export function nairaToKobo(value: unknown): number | null {
  let text: string;
  if (typeof value === 'string') text = value.trim();
  else if (typeof value === 'number' && Number.isFinite(value)) text = String(value);
  else return null;
  const m = NAIRA.exec(text);
  if (!m) return null;
  const kobo = BigInt(m[1]) * 100n + BigInt((m[2] ?? '').padEnd(2, '0') || '0');
  return kobo <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(kobo) : null;
}
