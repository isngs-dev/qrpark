import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  PayloadTooLargeException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma.service';
import { SiteService } from '../site.service';
import { AuditService, changes } from '../audit/audit.service';
import { assertCode, cleanName } from '../config/config-rules';
import { isUniqueViolation } from '../tickets/ticket-issuer';
import { newPaymentReference } from '../tickets/ticket-codes';
import { ReceiptStore } from './receipt-store';
import { markPassPeriodPaid } from './pass-paid';
import { EMAIL_ANSWER_MINUTES, deskPayAvailability } from './pass-links';
import { GatewayRegistry } from '../gateways/payment-gateway';
import { mailDelivery } from '../mail/mail.service';
import { RECEIPT_ANSWER_MINUTES, RECEIPT_RESENDABLE } from '../mail/receipt-mail.service';
import { REMINDER_LOST_MINUTES } from '../mail/reminder-mail.service';
import {
  RECEIPT_MAX_BYTES,
  assertPassAmount,
  cleanAllowedMonths,
  cleanCancelReason,
  cleanEmail,
  cleanHolderName,
  cleanPhone,
  cleanPlate,
  isoDay,
  passState,
  sniffImage,
  type PassState,
} from './pass-rules';

/**
 * PASS-1: passes, in the Admin Portal (docs/pass-flow.md; docs/api.md "Admin:
 * passes"). ADMIN only (the controller says so).
 *
 * Every write locks the PASS row first (FOR UPDATE), so the writes for one
 * pass (a period, a payment, a cancel, a print) happen one at a time. The
 * database backs every rule (0009_passes): one pass per plate, no QR until
 * paid, the dates set by the database, the amount frozen once a payment
 * exists, cancel only before any payment, PAID only through a SUCCESS payment
 * of the period's own. Every change is audited in the same transaction.
 *
 * A pass token (the QR) is never logged and never written to an audit row.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CUSTOMER_CATEGORY = {
  id: true,
  code: true,
  name: true,
  allowedMonths: true,
  receiptRequired: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
} as const;
/** The portal shows at most this many passes in one list. */
const LIST_LIMIT = 1000;
/** "Expiring" in the list: valid until within this many days. */
const EXPIRING_DAYS = 7;

/**
 * PASS-2c: 'all' hides cancelled passes (they are never deleted: the audit
 * trail, their payments and the plate's history point at them); 'cancelled'
 * shows only them; 'everything' shows both.
 */
export type PassListFilter = 'all' | 'unpaid' | 'link' | 'sticker' | 'active' | 'expiring' | 'expired' | 'cancelled' | 'everything';

type Tx = Prisma.TransactionClient;

const PASS_FULL = {
  id: true,
  holderName: true,
  phone: true,
  email: true,
  plate: true,
  receiptFileId: true,
  createdAt: true,
  cancelledAt: true,
  cancelReason: true,
  createdBy: { select: { name: true, deletedAt: true } },
  cancelledBy: { select: { name: true, deletedAt: true } },
  vehicleCategory: { select: { id: true, code: true, name: true } },
  customerCategory: { select: { id: true, code: true, name: true, allowedMonths: true, receiptRequired: true } },
  periods: {
    orderBy: { seq: 'asc' as const },
    select: {
      id: true,
      seq: true,
      months: true,
      amountKobo: true,
      status: true,
      startDate: true,
      endDate: true,
      createdAt: true,
      createdBy: { select: { name: true, deletedAt: true } },
      paidPayment: {
        select: { id: true, method: true, reference: true, paidAt: true, operator: { select: { name: true, deletedAt: true } } },
      },
      payments: { select: { id: true, status: true } },
      // PASS-2: a live link (not revoked, not used; an expired one included) freezes the amount.
      payLinks: { where: { revokedAt: null, usedAt: null }, select: { id: true } },
    },
  },
  tokens: { where: { revokedAt: null }, select: { printCount: true, firstPrintedAt: true } },
} satisfies Prisma.PassSelect;

type PassRow = Prisma.PassGetPayload<{ select: typeof PASS_FULL }>;

const who = (u: { name: string; deletedAt: Date | null } | null | undefined) =>
  u ? (u.deletedAt ? `${u.name} (deleted)` : u.name) : null;

@Injectable()
export class PassesService {
  private readonly logger = new Logger(PassesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly site: SiteService,
    private readonly audit: AuditService,
    private readonly receipts: ReceiptStore,
    private readonly gateways: GatewayRegistry,
  ) {}

  // ------------------------------------------------------ customer categories

  async listCustomerCategories() {
    const siteId = await this.site.getId();
    return this.prisma.customerCategory.findMany({
      where: { siteId },
      orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
      select: CUSTOMER_CATEGORY,
    });
  }

  async createCustomerCategory(
    input: { code: string; name: string; allowedMonths: number[]; receiptRequired: boolean },
    actorId: string,
  ) {
    const siteId = await this.site.getId();
    const code = assertCode(input.code, 'customer category');
    const name = cleanName(input.name, 'customer category');
    const allowedMonths = cleanAllowedMonths(input.allowedMonths);
    const receiptRequired = input.receiptRequired === true;
    try {
      return await this.prisma.$transaction(async (tx) => {
        const created = await tx.customerCategory.create({
          data: { siteId, code, name, allowedMonths, receiptRequired },
          select: CUSTOMER_CATEGORY,
        });
        await this.audit.record({
          client: tx,
          actorId,
          action: 'CUSTOMER_CATEGORY_CREATED',
          targetType: 'customer_category',
          targetId: created.id,
          detail: { code, name, allowedMonths: allowedMonths.join(', '), receiptRequired },
        });
        return created;
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictException(`A customer category with code "${code}" already exists`);
      throw error;
    }
  }

  /** Rename, change the durations or the receipt rule, (de)activate. Passes already created keep what they were created with. */
  async updateCustomerCategory(
    id: string,
    input: { name?: string; allowedMonths?: number[]; receiptRequired?: boolean; isActive?: boolean },
    actorId: string,
  ) {
    const siteId = await this.site.getId();
    if (!UUID.test(id)) throw new NotFoundException('Unknown customer category');
    const data: { name?: string; allowedMonths?: number[]; receiptRequired?: boolean; isActive?: boolean } = {};
    if (input.name !== undefined) data.name = cleanName(input.name, 'customer category');
    if (input.allowedMonths !== undefined) data.allowedMonths = cleanAllowedMonths(input.allowedMonths);
    if (input.receiptRequired !== undefined) data.receiptRequired = input.receiptRequired;
    if (input.isActive !== undefined) data.isActive = input.isActive;
    if (Object.keys(data).length === 0) throw new BadRequestException('Nothing to change');
    return this.prisma.$transaction(async (tx) => {
      const before = await tx.customerCategory.findFirst({ where: { id, siteId }, select: CUSTOMER_CATEGORY });
      if (!before) throw new NotFoundException('Unknown customer category');
      const after = await tx.customerCategory.update({ where: { id }, data, select: CUSTOMER_CATEGORY });
      const flat = (c: typeof before) => ({ ...c, allowedMonths: c.allowedMonths.join(', ') });
      const changed = changes(flat(before), flat(after), ['name', 'allowedMonths', 'receiptRequired', 'isActive']);
      if (Object.keys(changed).length === 0) throw new BadRequestException('Nothing to change');
      await this.audit.record({
        client: tx,
        actorId,
        action: 'CUSTOMER_CATEGORY_UPDATED',
        targetType: 'customer_category',
        targetId: id,
        detail: { code: after.code, ...changed },
      });
      return after;
    });
  }

  // ------------------------------------------------------------------ receipts

  /**
   * A receipt image, before the pass is created. The type comes from the
   * leading bytes (JPEG or PNG only); 5 MB at most; the original is kept.
   * Audited (type and size only).
   */
  async uploadReceipt(bytes: unknown, actorId: string) {
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
      throw new BadRequestException('Send the image itself as the request body (Content-Type image/jpeg or image/png)');
    }
    if (bytes.length > RECEIPT_MAX_BYTES) throw new PayloadTooLargeException('A receipt image is at most 5 MB');
    const contentType = sniffImage(bytes);
    if (!contentType) throw new BadRequestException('A receipt must be a JPEG or PNG image');
    const siteId = await this.site.getId();
    const id = randomUUID();
    const sha256 = ReceiptStore.sha256(bytes);
    await this.receipts.write(id, bytes);
    try {
      return await this.prisma.$transaction(async (tx) => {
        const row = await tx.storedFile.create({
          data: { id, siteId, kind: 'PASS_RECEIPT', contentType, sizeBytes: bytes.length, sha256, uploadedById: actorId },
          select: { id: true, contentType: true, sizeBytes: true, uploadedAt: true },
        });
        await this.audit.record({
          client: tx,
          actorId,
          action: 'PASS_RECEIPT_UPLOADED',
          targetType: 'stored_file',
          targetId: id,
          detail: { contentType, sizeBytes: bytes.length },
        });
        return row;
      });
    } catch (error) {
      await this.receipts.discardUnsaved(id);
      throw error;
    }
  }

  /** A pass's receipt image: admins only, EVERY view audited. 404 when the pass has none. */
  async readReceipt(passId: string, actorId: string) {
    const siteId = await this.site.getId();
    if (!UUID.test(passId)) throw new NotFoundException('Unknown pass');
    const pass = await this.prisma.pass.findFirst({
      where: { id: passId, siteId },
      select: { plate: true, receiptFile: { select: { id: true, contentType: true, sha256: true } } },
    });
    if (!pass || !pass.receiptFile) throw new NotFoundException('This pass has no receipt');
    const bytes = await this.receipts.read(pass.receiptFile.id, pass.receiptFile.sha256);
    await this.audit.record({
      actorId,
      action: 'PASS_RECEIPT_VIEWED',
      targetType: 'pass',
      targetId: passId,
      detail: { plate: pass.plate },
    });
    const ext = pass.receiptFile.contentType === 'image/png' ? 'png' : 'jpg';
    return { bytes, contentType: pass.receiptFile.contentType, filename: `receipt-${pass.plate.replace(/[^A-Z0-9]/g, '')}.${ext}` };
  }

  // -------------------------------------------------------------------- passes

  private async today(db: Tx | PrismaService = this.prisma): Promise<string> {
    const [{ today }] = await db.$queryRaw<Array<{ today: string }>>`SELECT lagos_today()::text AS today`;
    return today;
  }

  private async minAmount(db: Tx | PrismaService, siteId: string): Promise<number | null> {
    const s = await db.siteSetting.findUnique({ where: { siteId }, select: { passMinAmountKobo: true } });
    return s?.passMinAmountKobo ?? null;
  }

  private view(p: PassRow, today: string) {
    const { state, validUntil } = passState(p, today);
    const token = p.tokens[0] ?? null;
    const unpaid = p.periods.find((x) => x.status === 'UNPAID') ?? null;
    return {
      id: p.id,
      holderName: p.holderName,
      phone: p.phone,
      email: p.email,
      plate: p.plate,
      vehicleCategory: p.vehicleCategory,
      customerCategory: { id: p.customerCategory.id, code: p.customerCategory.code, name: p.customerCategory.name },
      allowedMonths: p.customerCategory.allowedMonths,
      hasReceipt: p.receiptFileId !== null,
      state,
      today,
      validUntil,
      sticker: token ? { printed: token.printCount > 0, printCount: token.printCount, firstPrintedAt: token.firstPrintedAt } : null,
      awaitingPayment: unpaid
        ? {
            periodId: unpaid.id,
            seq: unpaid.seq,
            months: unpaid.months,
            amountKobo: unpaid.amountKobo,
            // PASS-2 (Q2): frozen while a link is live (expired included, until revoked) or once any payment exists.
            amountFrozen: unpaid.payments.length > 0 || unpaid.payLinks.length > 0,
            linkLive: unpaid.payLinks.length > 0,
            paymentPending: unpaid.payments.some((x) => x.status === 'PENDING'),
          }
        : null,
      periods: p.periods.map((x) => ({
        id: x.id,
        seq: x.seq,
        months: x.months,
        amountKobo: x.amountKobo,
        status: x.status,
        startDate: isoDay(x.startDate),
        endDate: isoDay(x.endDate),
        createdAt: x.createdAt,
        createdBy: who(x.createdBy),
        paid: x.paidPayment
          ? { method: x.paidPayment.method, paidAt: x.paidPayment.paidAt, by: who(x.paidPayment.operator) }
          : null,
      })),
      createdAt: p.createdAt,
      createdBy: who(p.createdBy),
      cancelled: p.cancelledAt ? { at: p.cancelledAt, by: who(p.cancelledBy), reason: p.cancelReason } : null,
      // A cancel is offered only while nothing was ever paid or is in progress (pass_guard).
      canCancel:
        p.cancelledAt === null &&
        p.periods.every((x) => x.status === 'UNPAID') &&
        p.periods.every((x) => x.payments.every((y) => y.status !== 'SUCCESS' && y.status !== 'PENDING')),
    };
  }

  /** Newest first, at most 1000. q matches the plate (spaces and dashes ignored), the name or the phone. */
  async list(filter: PassListFilter = 'all', q?: string) {
    const siteId = await this.site.getId();
    const today = await this.today();
    // PASS-2c: cancelled or not is decided in the query, so the limit counts only what is shown.
    const where: Prisma.PassWhereInput = {
      siteId,
      ...(filter === 'cancelled' ? { cancelledAt: { not: null } } : filter === 'everything' ? {} : { cancelledAt: null }),
    };
    const term = q?.trim();
    if (term) {
      const plate = term.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
      const digits = term.replace(/[^0-9]/g, '');
      where.OR = [
        { holderName: { contains: term, mode: 'insensitive' } },
        ...(plate.length >= 2 ? [{ plateNorm: { contains: plate } }] : []),
        ...(digits.length >= 4 ? [{ phone: { contains: digits } }] : []),
      ];
    }
    const rows = await this.prisma.pass.findMany({ where, orderBy: { createdAt: 'desc' }, take: LIST_LIMIT, select: PASS_FULL });
    const soon = addDays(today, EXPIRING_DAYS);
    const keep = (v: ReturnType<PassesService['view']>): boolean => {
      switch (filter) {
        case 'unpaid':
          return v.state === 'UNPAID';
        case 'link':
          return v.state !== 'CANCELLED' && v.awaitingPayment !== null && v.awaitingPayment.linkLive;
        case 'sticker':
          return (v.state === 'ACTIVE' || v.state === 'EXPIRED') && v.sticker !== null && !v.sticker.printed;
        case 'active':
          return v.state === 'ACTIVE';
        case 'expiring':
          return v.state === 'ACTIVE' && v.validUntil !== null && v.validUntil <= soon;
        case 'expired':
          return v.state === 'EXPIRED';
        case 'cancelled':
          return v.state === 'CANCELLED';
        default:
          return true;
      }
    };
    return rows.map((r) => this.view(r, today)).filter(keep).map(({ periods: _p, ...v }) => v);
  }

  async get(id: string) {
    const siteId = await this.site.getId();
    if (!UUID.test(id)) throw new NotFoundException('Unknown pass');
    const row = await this.prisma.pass.findFirst({ where: { id, siteId }, select: PASS_FULL });
    if (!row) throw new NotFoundException('Unknown pass');
    const v = this.view(row, await this.today());
    const waiting = v.awaitingPayment;
    const gateway = this.gateways.current();
    return {
      ...v,
      // PASS-2c: the period's online payment in progress (its gateway, when, and whether it was opened at the desk).
      awaitingPayment: waiting ? { ...waiting, online: await this.onlinePayment(waiting.periodId) } : null,
      // PASS-2c: whether "Pay by card or bank transfer now" can be offered, and why not.
      deskPay:
        waiting && v.state !== 'CANCELLED'
          ? deskPayAvailability({ provider: gateway.provider, configured: gateway.isConfigured(), refusal: this.gateways.onlineRefusal() }, process.env.PASS_PAY_URL?.trim() || null, waiting.amountKobo)
          : null,
      payLink: waiting ? await this.payLink(waiting.periodId) : null,
      emails: await this.emails(id),
      // PASS-2b: "off" -> the portal says email is off on this server.
      mailDelivery: mailDelivery(process.env),
    };
  }

  /**
   * PASS-2b: the latest link email and the latest receipt email of the pass,
   * each with its status and time (plan section 7.5). Derived, never stored:
   *   NO_ANSWER  a link email still SENDING after EMAIL_ANSWER_MINUTES, or a
   *              receipt still SENDING after RECEIPT_ANSWER_MINUTES (the job
   *              was lost): shown "not sent".
   * A receipt may be sent again (resendable) when FAILED, BOUNCED, DROPPED,
   * NOT_SENT or NO_ANSWER; the period named is the one its payment paid.
   */
  private async emails(passId: string) {
    const rows = await this.prisma.$queryRaw<
      Array<{ kind: string; status: string; at: Date; attempts: number; error: string | null; stale: boolean; period_id: string | null; period_seq: number | null }>
    >`
      SELECT DISTINCT ON (m.kind) m.kind::text AS kind, m.status::text AS status, m.updated_at AS at, m.attempts,
             m.error_category AS error,
             (m.created_at < now() - make_interval(mins => CASE WHEN m.kind::text = 'PASS_LINK' THEN ${EMAIL_ANSWER_MINUTES}::int ELSE ${RECEIPT_ANSWER_MINUTES}::int END)) AS stale,
             COALESCE(lp.id, pp.id)::text AS period_id, COALESCE(lp.seq, pp.seq) AS period_seq
        FROM email_message m
        LEFT JOIN pass_pay_link l ON l.id = m.pass_pay_link_id
        LEFT JOIN pass_period lp ON lp.id = l.pass_period_id
        LEFT JOIN payment pm ON pm.id = m.payment_id
        LEFT JOIN pass_period pp ON pp.id = pm.pass_period_id
       WHERE m.pass_id = ${passId}::uuid
       ORDER BY m.kind, m.created_at DESC`;
    const shape = (r: (typeof rows)[number] | undefined) => {
      if (!r) return null;
      const status = r.status === 'SENDING' && r.stale ? 'NO_ANSWER' : r.status;
      return { status, at: r.at, attempts: r.attempts, error: r.error, periodId: r.period_id, periodSeq: r.period_seq };
    };
    const link = shape(rows.find((r) => r.kind === 'PASS_LINK'));
    const receipt = shape(rows.find((r) => r.kind === 'PASS_RECEIPT'));
    const resendable = [...RECEIPT_RESENDABLE, 'NO_ANSWER'] as string[];
    return { link, receipt: receipt ? { ...receipt, resendable: resendable.includes(receipt.status) } : null, reminder: await this.reminder(passId) };
  }

  /**
   * PASS-4: the renewal reminder of the pass's LATEST paid or imported period (the one
   * that ends last), as the pass page shows it: its row (sent, delivered, not sent and
   * why), or, with no row, from when it is due (7 days before the end) and whether the
   * pass has already ended. A row still SENDING with no try for REMINDER_LOST_MINUTES is
   * NO_ANSWER. null: no period has an end date yet (never paid).
   */
  private async reminder(passId: string) {
    const [r] = await this.prisma.$queryRaw<
      Array<{ end_date: Date; due_from: Date; ended: boolean; status: string | null; at: Date | null; error: string | null; stale: boolean | null }>
    >`
      WITH latest AS (
        SELECT pp.id, pp.end_date FROM pass_period pp
         WHERE pp.pass_id = ${passId}::uuid AND pp.status::text IN ('PAID', 'IMPORTED') AND pp.end_date IS NOT NULL
         ORDER BY pp.end_date DESC, pp.seq DESC LIMIT 1
      )
      SELECT l.end_date, (l.end_date - 7) AS due_from, (lagos_today() > l.end_date) AS ended,
             m.status::text AS status, m.updated_at AS at, m.error_category AS error,
             (m.status::text = 'SENDING' AND m.updated_at < now() - make_interval(mins => ${REMINDER_LOST_MINUTES}::int)) AS stale
        FROM latest l LEFT JOIN email_message m ON m.pass_period_id = l.id`;
    if (!r) return null;
    return {
      status: r.status === 'SENDING' && r.stale ? 'NO_ANSWER' : r.status,
      at: r.at,
      error: r.error,
      dueFrom: r.due_from,
      endDate: r.end_date,
      ended: r.ended,
    };
  }

  /**
   * PASS-2: the latest payment link of the period waiting for payment, and its
   * email, as the pass page shows them. Never the token (only its hash is
   * stored). An email still SENDING with no answer from the mail service
   * after EMAIL_ANSWER_MINUTES (database clock) is shown NOT_SENT: the process
   * may have stopped between saving the link and sending it. That link stays
   * live (the admin revokes it or sends a new one); see docs/pass-flow.md.
   */
  /** PASS-2c: the period's PENDING online payment, if any: never its reference or checkout address. */
  private async onlinePayment(periodId: string) {
    const [p] = await this.prisma.$queryRaw<Array<{ provider: string; created_at: Date; via: string | null; past_window: boolean }>>`
      SELECT p.provider::text AS provider, p.created_at, l.via::text AS via,
             (p.created_at < now() - interval '40 minutes') AS past_window
        FROM payment p LEFT JOIN pass_pay_link l ON l.id = p.pass_pay_link_id
       WHERE p.pass_period_id = ${periodId}::uuid AND p.status = 'PENDING' AND p.provider IS NOT NULL`;
    return p ? { provider: p.provider, startedAt: p.created_at, via: p.via ?? 'EMAIL', checkoutExpired: p.past_window } : null;
  }

  private async payLink(periodId: string) {
    const [l] = await this.prisma.$queryRaw<
      Array<{
        id: string; created_at: Date; expires_at: Date; expired: boolean; open_count: number; first_opened_at: Date | null;
        used_at: Date | null; revoked_at: Date | null; revoked_reason: string | null; via: string;
        created_by: string; created_by_deleted: Date | null; revoked_by: string | null; revoked_by_deleted: Date | null;
        e_status: string | null; e_at: Date | null; e_error: string | null; e_stale: boolean | null;
      }>
    >`
      SELECT l.id::text, l.created_at, l.expires_at, (now() >= l.expires_at) AS expired, l.open_count, l.first_opened_at,
             l.used_at, l.revoked_at, l.revoked_reason::text AS revoked_reason, l.via::text AS via,
             cu.name AS created_by, cu.deleted_at AS created_by_deleted, ru.name AS revoked_by, ru.deleted_at AS revoked_by_deleted,
             e.status::text AS e_status, e.updated_at AS e_at, e.error_category AS e_error,
             (e.created_at < now() - make_interval(mins => ${EMAIL_ANSWER_MINUTES}::int)) AS e_stale
        FROM pass_pay_link l
        JOIN app_user cu ON cu.id = l.created_by
        LEFT JOIN app_user ru ON ru.id = l.revoked_by
        LEFT JOIN LATERAL (SELECT * FROM email_message m WHERE m.pass_pay_link_id = l.id ORDER BY m.created_at DESC LIMIT 1) e ON true
       WHERE l.pass_period_id = ${periodId}::uuid
       ORDER BY l.created_at DESC
       LIMIT 1`;
    if (!l) return null;
    const state = l.used_at ? 'USED' : l.revoked_at ? 'REVOKED' : l.expired ? 'EXPIRED' : 'LIVE';
    // PASS-2b: was NOT_SENT; NOT_SENT now means "email is off on this server".
    const emailStatus = l.e_status === 'SENDING' && l.e_stale ? 'NO_ANSWER' : l.e_status;
    return {
      state,
      // PASS-2c: EMAIL, or DESK (shown at the desk as a QR; no email).
      via: l.via,
      createdAt: l.created_at,
      createdBy: who({ name: l.created_by, deletedAt: l.created_by_deleted }),
      expiresAt: l.expires_at,
      // A hint only: mail scanners may open a link too.
      openCount: l.open_count,
      firstOpenedAt: l.first_opened_at,
      usedAt: l.used_at,
      revokedAt: l.revoked_at,
      revokedBy: l.revoked_by ? who({ name: l.revoked_by, deletedAt: l.revoked_by_deleted }) : null,
      revokedReason: l.revoked_reason,
      email: emailStatus ? { status: emailStatus, at: l.e_at, error: l.e_error } : null,
    };
  }

  /**
   * New pass, saved UNPAID with its first period. No QR yet. The amount is
   * typed by the admin (positive whole kobo, at or above the minimum when
   * set). A plate that already has a pass not cancelled is refused (409): the
   * database's pass_one_per_plate decides, so two at once cannot both win.
   */
  async create(
    input: {
      holderName: string;
      phone: string;
      email: string;
      plate: string;
      vehicleCategoryId: string;
      customerCategoryId: string;
      months: number;
      amountKobo: number;
      receiptFileId?: string | null;
    },
    actorId: string,
  ) {
    const siteId = await this.site.getId();
    const holderName = cleanHolderName(input.holderName);
    const phone = cleanPhone(input.phone);
    const email = cleanEmail(input.email);
    const { plate, plateNorm } = cleanPlate(input.plate);
    if (!UUID.test(input.vehicleCategoryId)) throw new BadRequestException('Unknown vehicle type');
    if (!UUID.test(input.customerCategoryId)) throw new BadRequestException('Unknown customer category');
    const receiptFileId = input.receiptFileId ?? null;
    if (receiptFileId !== null && !UUID.test(receiptFileId)) throw new BadRequestException('Unknown receipt');

    try {
      const id = await this.prisma.$transaction(async (tx) => {
        const amountKobo = assertPassAmount(input.amountKobo, await this.minAmount(tx, siteId));
        const vehicle = await tx.vehicleCategory.findFirst({ where: { id: input.vehicleCategoryId, siteId, isActive: true } });
        if (!vehicle) throw new BadRequestException('Unknown or inactive vehicle type');
        const customer = await tx.customerCategory.findFirst({ where: { id: input.customerCategoryId, siteId, isActive: true } });
        if (!customer) throw new BadRequestException('Unknown or inactive customer category');
        if (!customer.allowedMonths.includes(input.months)) {
          throw new BadRequestException(`${customer.name}: the duration must be one of ${customer.allowedMonths.join(', ')} months`);
        }
        if (customer.receiptRequired && receiptFileId === null) {
          throw new BadRequestException(`${customer.name}: upload the receipt image before creating the pass`);
        }
        if (receiptFileId !== null) {
          const file = await tx.storedFile.findFirst({ where: { id: receiptFileId, siteId, kind: 'PASS_RECEIPT' }, select: { pass: { select: { id: true } } } });
          if (!file) throw new BadRequestException('Unknown receipt');
          if (file.pass) throw new ConflictException('This receipt is already attached to another pass');
        }
        const held = await tx.pass.findFirst({ where: { siteId, plateNorm, cancelledAt: null }, select: { id: true } });
        if (held) throw new ConflictException(plateHeld(held.id));

        const pass = await tx.pass.create({
          data: {
            siteId,
            holderName,
            phone,
            email,
            plate,
            plateNorm,
            vehicleCategoryId: vehicle.id,
            customerCategoryId: customer.id,
            receiptFileId,
            createdById: actorId,
          },
          select: { id: true },
        });
        const period = await tx.passPeriod.create({
          data: { passId: pass.id, siteId, seq: 1, months: input.months, amountKobo, createdById: actorId },
          select: { id: true },
        });
        await this.audit.record({
          client: tx,
          actorId,
          action: 'PASS_CREATED',
          targetType: 'pass',
          targetId: pass.id,
          detail: { plate, holderName, customerCategory: customer.code, months: input.months, amountKobo },
        });
        await this.audit.record({
          client: tx,
          actorId,
          action: 'PASS_AMOUNT_SET',
          targetType: 'pass_period',
          targetId: period.id,
          detail: { plate, periodSeq: 1, amountKobo },
        });
        return pass.id;
      });
      return this.get(id);
    } catch (error) {
      if (isUniqueViolation(error)) {
        const target = JSON.stringify((error as { meta?: unknown }).meta ?? '');
        if (target.includes('receipt')) throw new ConflictException('This receipt is already attached to another pass');
        throw new ConflictException(plateHeld(null));
      }
      throw error;
    }
  }

  /** Locks the pass row; 404 for a pass of another site or none. */
  private async lockPass(tx: Tx, siteId: string, passId: string) {
    if (!UUID.test(passId)) throw new NotFoundException('Unknown pass');
    const [row] = await tx.$queryRaw<Array<{ id: string; plate: string; cancelled: boolean }>>`
      SELECT id::text AS id, plate, cancelled_at IS NOT NULL AS cancelled
        FROM pass WHERE id = ${passId}::uuid AND site_id = ${siteId}::uuid FOR UPDATE`;
    if (!row) throw new NotFoundException('Unknown pass');
    return row;
  }

  /** Renew: a new UNPAID period with the amount the admin types. Its dates are set when it is paid. */
  async openRenewal(passId: string, input: { months: number; amountKobo: number }, actorId: string) {
    const siteId = await this.site.getId();
    await this.prisma.$transaction(async (tx) => {
      const pass = await this.lockPass(tx, siteId, passId);
      if (pass.cancelled) throw new ConflictException('This pass is cancelled');
      const amountKobo = assertPassAmount(input.amountKobo, await this.minAmount(tx, siteId));
      const periods = await tx.passPeriod.findMany({ where: { passId }, select: { seq: true, status: true } });
      if (!periods.some((p) => p.status !== 'UNPAID')) {
        throw new ConflictException('The first period is not paid yet: take that payment instead of renewing');
      }
      if (periods.some((p) => p.status === 'UNPAID')) {
        throw new ConflictException('A renewal is already waiting for payment: change its amount or take its payment');
      }
      const full = await tx.pass.findUniqueOrThrow({ where: { id: passId }, select: { customerCategory: { select: { name: true, allowedMonths: true } } } });
      if (!full.customerCategory.allowedMonths.includes(input.months)) {
        throw new BadRequestException(`${full.customerCategory.name}: the duration must be one of ${full.customerCategory.allowedMonths.join(', ')} months`);
      }
      const seq = Math.max(...periods.map((p) => p.seq)) + 1;
      const period = await tx.passPeriod.create({
        data: { passId, siteId, seq, months: input.months, amountKobo, createdById: actorId },
        select: { id: true },
      });
      await this.audit.record({
        client: tx,
        actorId,
        action: 'PASS_RENEWAL_OPENED',
        targetType: 'pass_period',
        targetId: period.id,
        detail: { plate: pass.plate, periodSeq: seq, months: input.months, amountKobo },
      });
      await this.audit.record({
        client: tx,
        actorId,
        action: 'PASS_AMOUNT_SET',
        targetType: 'pass_period',
        targetId: period.id,
        detail: { plate: pass.plate, periodSeq: seq, amountKobo },
      });
    });
    return this.get(passId);
  }

  /**
   * Change the amount of a period waiting for payment. Frozen (409) once any
   * payment exists for it, and while a payment link is live (PASS-2, Q2: an
   * expired link too, until it is revoked). The database refuses it as well
   * (pass_period_guard).
   */
  async setAmount(passId: string, periodId: string, amountKoboInput: number, actorId: string) {
    const siteId = await this.site.getId();
    if (!UUID.test(periodId)) throw new NotFoundException('Unknown period');
    await this.prisma.$transaction(async (tx) => {
      const pass = await this.lockPass(tx, siteId, passId);
      if (pass.cancelled) throw new ConflictException('This pass is cancelled');
      const amountKobo = assertPassAmount(amountKoboInput, await this.minAmount(tx, siteId));
      const period = await tx.passPeriod.findFirst({
        where: { id: periodId, passId },
        select: {
          seq: true,
          status: true,
          amountKobo: true,
          _count: { select: { payments: true } },
          payLinks: { where: { revokedAt: null }, select: { id: true } },
        },
      });
      if (!period) throw new NotFoundException('Unknown period');
      if (period.status !== 'UNPAID' || period._count.payments > 0) {
        throw new ConflictException('The amount is frozen: a payment exists for this period');
      }
      if (period.payLinks.length > 0) {
        throw new ConflictException('The amount is frozen while a payment link is live: revoke the link first, then change the amount and send a new link');
      }
      if (period.amountKobo === amountKobo) throw new BadRequestException('Nothing to change');
      await tx.passPeriod.update({ where: { id: periodId }, data: { amountKobo } });
      await this.audit.record({
        client: tx,
        actorId,
        action: 'PASS_AMOUNT_SET',
        targetType: 'pass_period',
        targetId: periodId,
        detail: { plate: pass.plate, periodSeq: period.seq, amountKobo: { from: period.amountKobo, to: amountKobo } },
      });
    });
    return this.get(passId);
  }

  /**
   * "Confirm ₦N cash received" for a period waiting for payment, by an ADMIN,
   * once. A repeated click with the same idempotency key gets the same answer;
   * the database allows one SUCCESS per period whatever the key. The period
   * becomes PAID through this payment and the database sets its dates; the
   * first payment of a pass also issues its QR.
   */
  async confirmCash(passId: string, periodId: string, idempotencyKey: string, actorId: string, deviceRef: string) {
    const siteId = await this.site.getId();
    if (!UUID.test(periodId)) throw new NotFoundException('Unknown period');
    const replay = async () => {
      const existing = await this.prisma.payment.findUnique({
        where: { idempotencyKey },
        select: { operatorId: true, passPeriodId: true, method: true, siteId: true },
      });
      if (!existing) return false;
      if (existing.siteId !== siteId || existing.operatorId !== actorId || existing.passPeriodId !== periodId || existing.method !== 'CASH') {
        throw new ConflictException('This idempotency key has already been used for something else');
      }
      return true;
    };
    if (await replay()) return { created: false, pass: await this.get(passId) };
    let created = true;
    try {
      await this.prisma.$transaction(
        async (tx) => {
          const pass = await this.lockPass(tx, siteId, passId);
          // A repeat with the same key that waited on the lock: the first one's answer.
          if (await replay()) {
            created = false;
            return;
          }
          if (pass.cancelled) throw new ConflictException('This pass is cancelled');
          const period = await tx.passPeriod.findFirst({ where: { id: periodId, passId }, select: { seq: true, status: true, amountKobo: true } });
          if (!period) throw new NotFoundException('Unknown period');
          if (period.status !== 'UNPAID') throw new ConflictException('This period is already paid');
          const pending = await tx.payment.findFirst({ where: { passPeriodId: periodId, status: 'PENDING' }, select: { id: true } });
          if (pending) throw new ConflictException('An online payment for this period is in progress');
          const [{ db_now }] = await tx.$queryRaw<Array<{ db_now: Date }>>`SELECT now() AS db_now`;
          const payment = await tx.payment.create({
            data: {
              siteId,
              passPeriodId: periodId,
              amountKobo: period.amountKobo,
              method: 'CASH',
              status: 'SUCCESS',
              reference: newPaymentReference(),
              idempotencyKey,
              operatorId: actorId,
              gateId: null,
              deviceRef,
              paidAt: db_now,
            },
            select: { id: true },
          });
          const paid = await markPassPeriodPaid(tx, siteId, passId, periodId, payment.id);
          await this.audit.record({
            client: tx,
            actorId,
            action: 'PASS_CASH_CONFIRMED',
            targetType: 'payment',
            targetId: payment.id,
            detail: { plate: pass.plate, periodSeq: period.seq, amountKobo: period.amountKobo, startDate: paid.startDate, endDate: paid.endDate },
          });
        },
        { timeout: 15_000 },
      );
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      if (await replay()) return { created: false, pass: await this.get(passId) };
      throw new ConflictException('This period is already paid');
    }
    return { created, pass: await this.get(passId) };
  }

  /**
   * Cancel a pass that was never paid, with a reason: no PAID or IMPORTED
   * period and no SUCCESS or PENDING payment (ABANDONED and FAILED are fine).
   * The plate is free again. The database refuses anything else (pass_guard).
   */
  async cancel(passId: string, reasonInput: string, actorId: string) {
    const siteId = await this.site.getId();
    const reason = cleanCancelReason(reasonInput);
    await this.prisma.$transaction(async (tx) => {
      const pass = await this.lockPass(tx, siteId, passId);
      if (pass.cancelled) throw new ConflictException('This pass is already cancelled');
      const periods = await tx.passPeriod.findMany({
        where: { passId },
        select: { status: true, payments: { select: { status: true } } },
      });
      if (periods.some((p) => p.status !== 'UNPAID')) {
        throw new ConflictException('This pass has been paid: it cannot be cancelled');
      }
      if (periods.some((p) => p.payments.some((x) => x.status === 'SUCCESS' || x.status === 'PENDING'))) {
        throw new ConflictException('This pass has a payment that succeeded or is in progress: it cannot be cancelled');
      }
      const [{ db_now }] = await tx.$queryRaw<Array<{ db_now: Date }>>`SELECT now() AS db_now`;
      await tx.pass.update({ where: { id: passId }, data: { cancelledAt: db_now, cancelledById: actorId, cancelReason: reason } });
      // PASS-2: a live payment link of the pass stops with it.
      const stopped = await tx.$queryRaw<Array<{ id: string }>>`
        UPDATE pass_pay_link l SET revoked_at = now(), revoked_by = ${actorId}::uuid, revoked_reason = 'CANCELLED'
          FROM pass_period p
         WHERE l.pass_period_id = p.id AND p.pass_id = ${passId}::uuid AND l.revoked_at IS NULL AND l.used_at IS NULL
        RETURNING l.id::text AS id`;
      for (const link of stopped) {
        await this.audit.record({
          client: tx,
          actorId,
          action: 'PASS_LINK_REVOKED',
          targetType: 'pass_pay_link',
          targetId: link.id,
          detail: { plate: pass.plate, reason: 'CANCELLED' },
        });
      }
      await this.audit.record({
        client: tx,
        actorId,
        action: 'PASS_CANCELLED',
        targetType: 'pass',
        targetId: passId,
        detail: { plate: pass.plate, reason },
      });
    });
    return this.get(passId);
  }

  /**
   * What the sticker print page needs, the QR token included. REFUSED (409)
   * for a pass never paid: no QR, nothing printable, until payment is
   * confirmed. A reprint gives the SAME QR. Every release of the QR for
   * printing is audited (never the token), shown in the portal as "QR issued
   * for printing": the browser cannot tell us whether it was printed.
   */
  async sticker(passId: string, actorId: string) {
    const siteId = await this.site.getId();
    return this.prisma.$transaction(async (tx) => {
      const pass = await this.lockPass(tx, siteId, passId);
      if (pass.cancelled) throw new ConflictException('This pass is cancelled');
      // THE STICKER RULE: only a pass with a paid (or imported) period.
      const paid = await tx.passPeriod.count({ where: { passId, status: { in: ['PAID', 'IMPORTED'] } } });
      if (paid === 0) throw new ConflictException('This pass is not paid: no sticker until its payment is confirmed');
      const live = await tx.passToken.findFirst({ where: { passId, revokedAt: null }, select: { id: true, token: true, printCount: true } });
      const [{ db_now }] = await tx.$queryRaw<Array<{ db_now: Date }>>`SELECT now() AS db_now`;
      const printed = live
        ? await tx.passToken.update({
            where: { id: live.id },
            data: { printCount: { increment: 1 }, ...(live.printCount === 0 ? { firstPrintedAt: db_now } : {}) },
            select: { printCount: true },
          })
        : null;
      const full = await tx.pass.findUniqueOrThrow({
        where: { id: passId },
        select: {
          holderName: true,
          plate: true,
          vehicleCategory: { select: { name: true } },
          customerCategory: { select: { name: true } },
          periods: { select: { status: true, startDate: true, endDate: true } },
          site: { select: { setting: { select: { displayName: true, receiptOrgName: true, receiptContactLine: true } } } },
        },
      });
      await this.audit.record({
        client: tx,
        actorId,
        action: 'PASS_STICKER_PRINTED',
        targetType: 'pass',
        targetId: passId,
        detail: { plate: full.plate, printCount: printed?.printCount ?? 0 },
      });
      const { validUntil } = passState({ cancelledAt: null, periods: full.periods }, await this.today(tx));
      const setting = full.site.setting;
      return {
        token: live?.token ?? null,
        holderName: full.holderName,
        plate: full.plate,
        vehicleCategory: full.vehicleCategory.name,
        customerCategory: full.customerCategory.name,
        validUntil,
        printCount: printed?.printCount ?? 0,
        brandLine: setting?.receiptOrgName ?? setting?.displayName ?? '',
        contactLine: setting?.receiptContactLine ?? null,
      };
    });
  }
}

function plateHeld(passId: string | null): string {
  return (
    'This plate already has a pass (active, unpaid or expired). Renew that pass instead' +
    (passId ? ` (pass ${passId}).` : '.')
  );
}

function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export type { PassState };
