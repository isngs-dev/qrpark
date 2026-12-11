import type { Prisma } from '@prisma/client';
import { newToken } from '../tickets/ticket-codes';
import { isoDay } from './pass-rules';

/**
 * The one place a pass period becomes PAID, for cash (PassesService.confirmCash)
 * and for Monnify (SettlementService, PASS-2). Moved here unchanged from
 * PassesService.markPeriodPaid (PASS-1) so both paths share it.
 *
 * The period becomes PAID through [paymentId] (a SUCCESS payment of its own;
 * the database checks it and SETS THE DATES). The pass's first payment also
 * issues its QR: 32 random bytes, never a ticket's. PASS-2: the period's live
 * payment link, if any, is marked used (it opens nothing more).
 */
export async function markPassPeriodPaid(tx: Prisma.TransactionClient, siteId: string, passId: string, periodId: string, paymentId: string) {
  const paid = await tx.passPeriod.update({
    where: { id: periodId },
    data: { status: 'PAID', paidPaymentId: paymentId },
    select: { startDate: true, endDate: true },
  });
  const live = await tx.passToken.findFirst({ where: { passId, revokedAt: null }, select: { id: true } });
  if (!live) {
    let token = newToken();
    // A ticket token and a pass token never coincide (2^256 makes it theoretical; this makes it certain).
    while (await tx.ticket.findFirst({ where: { token }, select: { id: true } })) token = newToken();
    await tx.passToken.create({ data: { passId, siteId, token, reason: 'FIRST_PAYMENT' } });
  }
  await tx.$executeRaw`
    UPDATE pass_pay_link SET used_at = now()
     WHERE pass_period_id = ${periodId}::uuid AND revoked_at IS NULL AND used_at IS NULL`;
  return { startDate: isoDay(paid.startDate), endDate: isoDay(paid.endDate) };
}
