import { BadRequestException } from '@nestjs/common';
import { MAX_KOBO } from '../config/config-rules';

/**
 * PASS-1: the pure rules for passes (docs/pass-flow.md, docs/schema.md).
 * The database checks the same shapes (0009_passes); these give a plain 400
 * first, and never echo what was typed.
 */

/** 5 MB: the largest receipt image (stored_file_size_check). */
export const RECEIPT_MAX_BYTES = 5 * 1024 * 1024;
export const MAX_CANCEL_REASON = 200;

/** The plate compared without spaces, dashes or case: "abc-123" is "ABC123". Mirrors pass_plate_norm_check. */
export function normalizePlate(plate: string): string {
  return plate.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
}

/** The plate as shown: trimmed, inner spaces collapsed, upper case; 1-20 characters, 2-15 letters and digits. */
export function cleanPlate(value: unknown): { plate: string; plateNorm: string } {
  if (typeof value !== 'string') throw new BadRequestException('plate must be text');
  const plate = value.trim().replace(/\s+/g, ' ').toUpperCase();
  const plateNorm = normalizePlate(plate);
  if (plate.length < 1 || plate.length > 20 || !/^[A-Z0-9]{2,15}$/.test(plateNorm)) {
    throw new BadRequestException('plate must have 2 to 15 letters and digits (spaces and dashes allowed), at most 20 characters');
  }
  return { plate, plateNorm };
}

export function cleanHolderName(value: unknown): string {
  if (typeof value !== 'string') throw new BadRequestException('holderName must be text');
  const name = value.trim().replace(/\s+/g, ' ');
  if (name.length < 1 || name.length > 100) throw new BadRequestException('holderName must be 1 to 100 characters');
  return name;
}

/** Digits with an optional leading +; spaces, dashes, dots and brackets dropped. 7-15 digits. */
export function cleanPhone(value: unknown): string {
  if (typeof value !== 'string') throw new BadRequestException('phone must be text');
  const phone = value.trim().replace(/[\s\-().]/g, '');
  if (!/^\+?[0-9]{7,15}$/.test(phone)) throw new BadRequestException('phone must be 7 to 15 digits, optionally starting with +');
  return phone;
}

export function cleanEmail(value: unknown): string {
  if (typeof value !== 'string') throw new BadRequestException('email must be text');
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new BadRequestException('email is not a valid address');
  return email;
}

/**
 * A pass amount: a positive whole number of kobo, at or above the minimum when
 * the minimum is on (minKobo not null). Typed by an admin; never from an app.
 */
export function assertPassAmount(value: unknown, minKobo: number | null): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new BadRequestException('amountKobo must be a whole number of kobo');
  }
  if (value < 1) throw new BadRequestException('amountKobo must be at least 1 kobo');
  if (value > MAX_KOBO) throw new BadRequestException(`amountKobo must be at most ${MAX_KOBO}`);
  if (minKobo !== null && value < minKobo) {
    throw new BadRequestException(`amountKobo is below the pass minimum (${minKobo} kobo)`);
  }
  return value;
}

/** Durations a customer category allows: 1-12 distinct choices of 1-24 months, sorted. */
export function cleanAllowedMonths(value: unknown): number[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 12) {
    throw new BadRequestException('allowedMonths must list 1 to 12 durations');
  }
  for (const m of value) {
    if (typeof m !== 'number' || !Number.isInteger(m) || m < 1 || m > 24) {
      throw new BadRequestException('each allowed duration must be a whole number of months from 1 to 24');
    }
  }
  const sorted = [...new Set(value as number[])].sort((a, b) => a - b);
  if (sorted.length !== value.length) throw new BadRequestException('allowedMonths must not repeat a duration');
  return sorted;
}

export function cleanCancelReason(value: unknown): string {
  if (typeof value !== 'string') throw new BadRequestException('reason must be text');
  const reason = value.trim().replace(/\s+/g, ' ');
  if (reason.length < 1 || reason.length > MAX_CANCEL_REASON) {
    throw new BadRequestException(`reason is required, at most ${MAX_CANCEL_REASON} characters`);
  }
  return reason;
}

/**
 * The image type from its LEADING BYTES, never from a name or a declared type.
 * JPEG: FF D8 FF. PNG: 89 50 4E 47 0D 0A 1A 0A. Anything else: null.
 */
export function sniffImage(bytes: Buffer): 'image/jpeg' | 'image/png' | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length >= png.length && png.every((b, i) => bytes[i] === b)) return 'image/png';
  return null;
}

export type PassState = 'CANCELLED' | 'UNPAID' | 'ACTIVE' | 'EXPIRED';

/** A Lagos date as YYYY-MM-DD (Prisma returns a DATE at UTC midnight). */
export function isoDay(d: Date | null): string | null {
  return d === null ? null : d.toISOString().slice(0, 10);
}

/**
 * A pass's state on [today] (Lagos, from the database clock): CANCELLED; UNPAID
 * (never paid or imported); ACTIVE (a paid or imported period covers today);
 * otherwise EXPIRED. validUntil is the latest paid or imported end date.
 */
export function passState(
  pass: { cancelledAt: Date | null; periods: Array<{ status: string; startDate: Date | null; endDate: Date | null }> },
  today: string,
): { state: PassState; validUntil: string | null } {
  const paid = pass.periods.filter((p) => p.status !== 'UNPAID' && p.startDate && p.endDate);
  const validUntil = paid.reduce<string | null>((max, p) => {
    const end = isoDay(p.endDate)!;
    return max === null || end > max ? end : max;
  }, null);
  if (pass.cancelledAt) return { state: 'CANCELLED', validUntil };
  if (paid.length === 0) return { state: 'UNPAID', validUntil: null };
  const covered = paid.some((p) => isoDay(p.startDate)! <= today && today <= isoDay(p.endDate)!);
  return { state: covered ? 'ACTIVE' : 'EXPIRED', validUntil };
}

const LAGOS_CLOCK = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Lagos', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/** PASS-2c: a time as the portal says it, "14:05" in Lagos. */
export function lagosClock(at: Date): string {
  return LAGOS_CLOCK.format(at);
}
