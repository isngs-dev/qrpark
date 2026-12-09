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
import { newPaymentReference, newToken } from '../tickets/ticket-codes';
import { ATTENTION_TEXT } from '../monnify/verdicts';
import { ReceiptStore } from './receipt-store';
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

export type PassListFilter = 'all' | 'unpaid' | 'sticker' | 'active' | 'expiring' | 'expired' | 'cancelled';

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
            // The amount may still change only while no payment exists for the period.
            amountFrozen: unpaid.payments.length > 0,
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
    const where: Prisma.PassWhereInput = { siteId };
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
    return this.view(row, await this.today());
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

  /** Change the amount of a period waiting for payment. Frozen (409) once any payment exists for it. */
  async setAmount(passId: string, periodId: string, amountKoboInput: number, actorId: string) {
    const siteId = await this.site.getId();
    if (!UUID.test(periodId)) throw new NotFoundException('Unknown period');
    await this.prisma.$transaction(async (tx) => {
      const pass = await this.lockPass(tx, siteId, passId);
      if (pass.cancelled) throw new ConflictException('This pass is cancelled');
      const amountKobo = assertPassAmount(amountKoboInput, await this.minAmount(tx, siteId));
      const period = await tx.passPeriod.findFirst({
        where: { id: periodId, passId },
        select: { seq: true, status: true, amountKobo: true, _count: { select: { payments: true } } },
      });
      if (!period) throw new NotFoundException('Unknown period');
      if (period.status !== 'UNPAID' || period._count.payments > 0) {
        throw new ConflictException('The amount is frozen: a payment exists for this period');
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
          const paid = await this.markPeriodPaid(tx, siteId, passId, periodId, payment.id);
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
   * The period becomes PAID through [paymentId] (a SUCCESS payment of its own;
   * the database checks it and SETS THE DATES). The pass's first payment also
   * issues its QR: 32 random bytes, never a ticket's.
   */
  private async markPeriodPaid(tx: Tx, siteId: string, passId: string, periodId: string, paymentId: string) {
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
    return { startDate: isoDay(paid.startDate), endDate: isoDay(paid.endDate) };
  }

  /**
   * PASS-2 calls this with a Monnify verify answer already judged PAID (our
   * reference, exact amount, NGN, a method we offered). Not wired to any
   * gateway in PASS-1 (the sweep and the late check ignore pass payments).
   *
   * A payment confirmed for a pass CANCELLED meanwhile is never PAID and never
   * lost: it goes to the attention list (PASS_CANCELLED), the money recorded.
   */
  async settleOnlinePaid(paymentId: string, method: 'CARD' | 'TRANSFER'): Promise<'settled' | 'already' | 'attention'> {
    const siteId = await this.site.getId();
    return this.prisma.$transaction(async (tx) => {
      const found = await tx.payment.findFirst({
        where: { id: paymentId, siteId, provider: 'MONNIFY', passPeriodId: { not: null } },
        select: { passPeriod: { select: { id: true, passId: true } } },
      });
      if (!found || !found.passPeriod) throw new NotFoundException('Unknown pass payment');
      const { id: periodId, passId } = found.passPeriod;
      const pass = await this.lockPass(tx, siteId, passId);
      const [payment] = await tx.$queryRaw<Array<{ status: string; reference: string; amount_kobo: number; attention_reason: string | null; db_now: Date }>>`
        SELECT status::text AS status, reference, amount_kobo, attention_reason::text AS attention_reason, now() AS db_now
          FROM payment WHERE id = ${paymentId}::uuid FOR UPDATE`;
      if (payment.status === 'SUCCESS' || payment.status === 'DUPLICATE') return 'already';
      if (pass.cancelled) {
        if (payment.attention_reason === null) {
          await tx.payment.update({
            where: { id: paymentId },
            data: { attentionReason: 'PASS_CANCELLED', attentionAt: payment.db_now, attentionAmountPaidKobo: payment.amount_kobo },
          });
          this.logger.error(`ATTENTION_PASS_CANCELLED for ${payment.reference}: ${ATTENTION_TEXT.PASS_CANCELLED}`);
        }
        return 'attention';
      }
      await tx.payment.update({ where: { id: paymentId }, data: { status: 'SUCCESS', method, paidAt: payment.db_now } });
      await this.markPeriodPaid(tx, siteId, passId, periodId, paymentId);
      // The pass id, never the plate or the holder: server logs carry no personal data.
      this.logger.log(`Pass payment ${payment.reference} SUCCESS (${method}); pass ${passId} period PAID`);
      return 'settled';
    });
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
   * confirmed. A reprint gives the SAME QR. Every print is audited (never
   * the token).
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
