import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { SiteService } from '../site.service';
import { AuditService } from '../audit/audit.service';
import { attentionText } from './settlement.service';
import { personLabel } from '../reports/report-rules';

/**
 * TRANSFER-1 (condition 1): "Payments needing attention" for the Admin
 * Portal. Monnify reported money received that is not ours to accept: a part
 * or over payment, a wrong amount or currency, a method we did not offer, a
 * reversal or a rejected transfer. These payments are never PAID and never
 * revenue (payment_attention_check); the admin settles or refunds them
 * off-system and marks each "handled off-system". Written new.
 *
 * The mark writes ONLY the attention columns (payment_guard refuses a change
 * of status, amount, paid time or method in the same update), and is audited.
 * Nothing here shows a token, a checkout link or Monnify's answer.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_NOTE = 500;

@Injectable()
export class AttentionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly site: SiteService,
    private readonly audit: AuditService,
  ) {}

  /** Newest first. open: not yet handled (the default); handled; or all. At most 500. */
  async list(state: 'open' | 'handled' | 'all' = 'open') {
    const siteId = await this.site.getId();
    const rows = await this.prisma.payment.findMany({
      where: {
        siteId,
        attentionReason: { not: null },
        ...(state === 'open' ? { attentionResolvedAt: null } : state === 'handled' ? { attentionResolvedAt: { not: null } } : {}),
      },
      orderBy: { attentionAt: 'desc' },
      take: 500,
      select: {
        id: true,
        reference: true,
        method: true,
        provider: true,
        status: true,
        amountKobo: true,
        createdAt: true,
        attentionReason: true,
        attentionAt: true,
        attentionAmountPaidKobo: true,
        attentionResolvedAt: true,
        attentionNote: true,
        attentionResolvedBy: { select: { name: true, deletedAt: true } },
        ticket: { select: { ticketNumber: true } },
        // PASS-1: a pass payment (no ticket, no booth) shows its pass instead.
        passPeriod: { select: { seq: true, pass: { select: { id: true, plate: true, holderName: true } } } },
        gate: { select: { code: true, name: true } },
        operator: { select: { name: true, deletedAt: true } },
      },
    });
    return rows.map((r) => ({
      id: r.id,
      reference: r.reference,
      ticketNumber: r.ticket?.ticketNumber ?? null,
      pass: r.passPeriod
        ? { id: r.passPeriod.pass.id, plate: r.passPeriod.pass.plate, holderName: r.passPeriod.pass.holderName, periodSeq: r.passPeriod.seq }
        : null,
      method: r.method,
      provider: r.provider,
      status: r.status,
      feeKobo: r.amountKobo,
      createdAt: r.createdAt,
      reason: r.attentionReason!,
      text: attentionText(r.attentionReason!, r.provider),
      reportedAt: r.attentionAt,
      amountReceivedKobo: r.attentionAmountPaidKobo,
      booth: r.gate ? { code: r.gate.code, name: r.gate.name } : null,
      operator: personLabel(r.operator.name, r.operator.deletedAt),
      countedAsRevenue: false as const,
      handled: r.attentionResolvedAt
        ? { at: r.attentionResolvedAt, by: personLabel(r.attentionResolvedBy?.name, r.attentionResolvedBy?.deletedAt), note: r.attentionNote }
        : null,
    }));
  }

  /**
   * "Handled off-system": once, by an admin, with an optional note. Writes the
   * attention columns only; 404 for a payment that needs no attention, 409
   * once handled.
   */
  async markHandled(id: string, note: string | undefined, actorId: string) {
    const siteId = await this.site.getId();
    const clean = note === undefined ? null : note.trim() || null;
    if (clean !== null && clean.length > MAX_NOTE) throw new BadRequestException(`note must be at most ${MAX_NOTE} characters`);
    if (!UUID.test(id)) throw new NotFoundException('Unknown payment');
    return this.prisma.$transaction(async (tx) => {
      const [row] = await tx.$queryRaw<Array<{ reason: string | null; resolved: boolean; reference: string; db_now: Date }>>`
        SELECT attention_reason::text AS reason, attention_resolved_at IS NOT NULL AS resolved, reference, now() AS db_now
          FROM payment WHERE id = ${id}::uuid AND site_id = ${siteId}::uuid FOR UPDATE`;
      if (!row || row.reason === null) throw new NotFoundException('Unknown payment');
      if (row.resolved) throw new ConflictException('This payment was already marked handled.');
      await tx.payment.update({
        where: { id },
        data: { attentionResolvedAt: row.db_now, attentionResolvedById: actorId, attentionNote: clean },
      });
      await this.audit.record({
        client: tx,
        actorId,
        action: 'PAYMENT_ATTENTION_HANDLED',
        targetType: 'payment',
        targetId: id,
        detail: { reference: row.reference, reason: row.reason, note: clean },
      });
      return { id, handledAt: row.db_now };
    });
  }
}
