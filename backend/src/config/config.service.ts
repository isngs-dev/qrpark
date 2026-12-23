import { ConflictException, Injectable, Logger, NotFoundException, BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { Prisma, type GateDirection } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { SiteService } from '../site.service';
import { AuditService, changes } from '../audit/audit.service';
import { paystackMode } from '../paystack/verdicts';
import { GatewayRegistry, paymentProviderSetting } from '../gateways/payment-gateway';
import { isSandboxApiKey } from '../monnify/verdicts';
import {
  assertCode,
  assertPaymentWindow,
  assertTransferWindow,
  assertPriceKobo,
  cleanDisplayName,
  cleanName,
  cleanReceiptLine,
} from './config-rules';

/**
 * Vehicle categories and prices, site settings, and gates. ADMIN only (the
 * controller says so).
 *
 * Copied from eparking backend/src/config/config.service.ts and adapted:
 * categories carry a flat price, settings are the site_setting row, and
 * EVERY change is audited in the same transaction as the change.
 */

const CATEGORY = { id: true, code: true, name: true, priceKobo: true, isActive: true, createdAt: true, updatedAt: true } as const;
const GATE = { id: true, code: true, name: true, direction: true, isActive: true, cardTerminalId: true, cardTerminalName: true, createdAt: true, updatedAt: true } as const;
const SETTINGS = {
  displayName: true,
  paymentWindowMinutes: true,
  transferWindowMinutes: true,
  receiptOrgName: true,
  receiptContactLine: true,
  passMinAmountKobo: true,
  // TERM-1: the switch for new card terminal payments, and the customer the requests are made to.
  terminalPaymentsEnabled: true,
  terminalCustomerCode: true,
  updatedAt: true,
} as const;

/** Read-only in the portal: from the environment, never stored. */
const withMode = <T extends object>(settings: T) => ({
  ...settings,
  paystackMode: paystackMode(process.env.PAYSTACK_SECRET_KEY),
  // PAY-2: which gateway new card payments use, and Monnify's mode. Read-only.
  paymentProvider: paymentProviderSetting(process.env.PAYMENT_PROVIDER) === 'MONNIFY' ? 'monnify' : 'paystack',
  monnifyMode: isSandboxApiKey(process.env.MONNIFY_API_KEY) ? 'sandbox' : 'not configured',
});

/** A unique-key clash becomes 409 with a plain message. */
function conflictOn(error: unknown, message: string): never {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
    throw new ConflictException(message);
  }
  throw error;
}

@Injectable()
export class ConfigService {
  private readonly logger = new Logger(ConfigService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly site: SiteService,
    private readonly audit: AuditService,
    private readonly gateways: GatewayRegistry,
  ) {}

  /** The settings with what only the server's environment says (read-only). Never a key. */
  private present<T extends object>(settings: T) {
    const terminal = this.gateways.terminal();
    return { ...withMode(settings), terminalMode: terminal.mode(), terminalKeySet: terminal.isConfigured() };
  }

  // ------------------------------------------------------------ categories

  async listCategories() {
    const siteId = await this.site.getId();
    return this.prisma.vehicleCategory.findMany({
      where: { siteId },
      orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
      select: CATEGORY,
    });
  }

  async createCategory(input: { code: string; name: string; priceKobo: number }, actorId: string) {
    const siteId = await this.site.getId();
    const code = assertCode(input.code, 'category');
    const name = cleanName(input.name, 'category');
    assertPriceKobo(input.priceKobo);

    try {
      return await this.prisma.$transaction(async (tx) => {
        const created = await tx.vehicleCategory.create({
          data: { siteId, code, name, priceKobo: input.priceKobo },
          select: CATEGORY,
        });
        await this.audit.record({
          client: tx,
          actorId,
          action: 'CATEGORY_CREATED',
          targetType: 'vehicle_category',
          targetId: created.id,
          detail: { code, name, priceKobo: created.priceKobo },
        });
        return created;
      });
    } catch (error) {
      conflictOn(error, `A category with code "${code}" already exists`);
    }
  }

  /**
   * Rename, set the price, or (de)activate. The code never changes: the app
   * sends it. A price change is its own audit action, because it decides
   * what everyone who arrives next pays; a payment already started keeps its
   * snapshot.
   */
  async updateCategory(
    id: string,
    input: { name?: string; priceKobo?: number; isActive?: boolean },
    actorId: string,
  ) {
    const siteId = await this.site.getId();
    const data: { name?: string; priceKobo?: number; isActive?: boolean } = {};
    if (input.name !== undefined) data.name = cleanName(input.name, 'category');
    if (input.priceKobo !== undefined) {
      assertPriceKobo(input.priceKobo);
      data.priceKobo = input.priceKobo;
    }
    if (input.isActive !== undefined) data.isActive = input.isActive;

    return this.prisma.$transaction(async (tx) => {
      const before = await tx.vehicleCategory.findFirst({ where: { id, siteId }, select: CATEGORY });
      if (!before) throw new NotFoundException('Unknown vehicle category at this site');

      const after = await tx.vehicleCategory.update({ where: { id }, data, select: CATEGORY });

      const price = changes(before, after, ['priceKobo']);
      const other = changes(before, after, ['name', 'isActive']);
      if (Object.keys(price).length === 0 && Object.keys(other).length === 0) {
        throw new BadRequestException('Nothing to change');
      }
      if (Object.keys(price).length > 0) {
        await this.audit.record({
          client: tx,
          actorId,
          action: 'CATEGORY_PRICE_CHANGED',
          targetType: 'vehicle_category',
          targetId: id,
          detail: { code: after.code, ...price },
        });
      }
      if (Object.keys(other).length > 0) {
        await this.audit.record({
          client: tx,
          actorId,
          action: 'CATEGORY_UPDATED',
          targetType: 'vehicle_category',
          targetId: id,
          detail: { code: after.code, ...other },
        });
      }
      return after;
    });
  }

  // -------------------------------------------------------------- settings

  async getSettings() {
    const siteId = await this.site.getId();
    const settings = await this.prisma.siteSetting.findUnique({ where: { siteId }, select: SETTINGS });
    if (!settings) throw new NotFoundException('This site has no settings row. Run: npm run seed:site');
    return this.present(settings);
  }

  /**
   * Change the payment window, the display name or the receipt lines. There
   * is no validity setting: a ticket is valid on its day of issue.
   */
  async updateSettings(
    input: {
      displayName?: string;
      paymentWindowMinutes?: number;
      transferWindowMinutes?: number;
      receiptOrgName?: string | null;
      receiptContactLine?: string | null;
      passMinAmountKobo?: number | null;
      terminalPaymentsEnabled?: boolean;
      terminalCustomerCode?: string | null;
    },
    actorId: string,
  ) {
    const siteId = await this.site.getId();
    const data: {
      displayName?: string;
      paymentWindowMinutes?: number;
      transferWindowMinutes?: number;
      receiptOrgName?: string | null;
      receiptContactLine?: string | null;
      passMinAmountKobo?: number | null;
      terminalPaymentsEnabled?: boolean;
      terminalCustomerCode?: string | null;
    } = {};
    if (input.displayName !== undefined) data.displayName = cleanDisplayName(input.displayName);
    if (input.paymentWindowMinutes !== undefined) {
      assertPaymentWindow(input.paymentWindowMinutes);
      data.paymentWindowMinutes = input.paymentWindowMinutes;
    }
    if (input.transferWindowMinutes !== undefined) {
      assertTransferWindow(input.transferWindowMinutes);
      data.transferWindowMinutes = input.transferWindowMinutes;
    }
    if (input.receiptOrgName !== undefined) data.receiptOrgName = cleanReceiptLine(input.receiptOrgName, 'receiptOrgName');
    if (input.receiptContactLine !== undefined) {
      data.receiptContactLine = cleanReceiptLine(input.receiptContactLine, 'receiptContactLine');
    }
    if (input.passMinAmountKobo !== undefined) {
      if (input.passMinAmountKobo !== null) assertPriceKobo(input.passMinAmountKobo, 'passMinAmountKobo');
      data.passMinAmountKobo = input.passMinAmountKobo;
    }
    if (input.terminalPaymentsEnabled !== undefined) data.terminalPaymentsEnabled = input.terminalPaymentsEnabled;
    if (input.terminalCustomerCode !== undefined) data.terminalCustomerCode = input.terminalCustomerCode?.trim() || null;
    if (Object.keys(data).length === 0) throw new BadRequestException('Nothing to change');

    return this.prisma.$transaction(async (tx) => {
      const before = await tx.siteSetting.findUnique({ where: { siteId }, select: SETTINGS });
      if (!before) throw new NotFoundException('This site has no settings row. Run: npm run seed:site');
      // TERM-1: on needs the key on the server and the customer code; off needs nothing.
      const on = data.terminalPaymentsEnabled ?? before.terminalPaymentsEnabled;
      const code = data.terminalCustomerCode === undefined ? before.terminalCustomerCode : data.terminalCustomerCode;
      if (on && !code) throw new ConflictException('Card on terminal needs the Paystack customer code (CUS_...). Set it first, or switch it off.');
      if (on && !before.terminalPaymentsEnabled && !this.gateways.terminal().isConfigured()) {
        throw new ConflictException('The card terminal key is not set on this server, so Card on terminal cannot be switched on.');
      }
      const after = await tx.siteSetting.update({ where: { siteId }, data, select: SETTINGS });

      const customerCodeChanged = before.terminalCustomerCode !== after.terminalCustomerCode;
      if (customerCodeChanged || before.terminalPaymentsEnabled !== after.terminalPaymentsEnabled) {
        await this.audit.record({
          client: tx,
          actorId,
          action: 'TERMINAL_SETTINGS_CHANGED',
          targetType: 'site_setting',
          targetId: siteId,
          detail: { ...changes(before, after, ['terminalPaymentsEnabled']), customerCodeChanged },
        });
      }
      const changed = changes(before, after, Object.keys(data).filter((k) => !k.startsWith('terminal')));
      if (Object.keys(changed).length > 0) {
        await this.audit.record({
          client: tx,
          actorId,
          action: 'SETTINGS_CHANGED',
          targetType: 'site_setting',
          targetId: siteId,
          detail: changed,
        });
      }
      return this.present(after);
    });
  }

  // ----------------------------------------------------------------- gates

  async listGates() {
    const siteId = await this.site.getId();
    return this.prisma.gate.findMany({
      where: { siteId },
      orderBy: [{ isActive: 'desc' }, { code: 'asc' }],
      select: GATE,
    });
  }

  async createGate(input: { code: string; name: string; direction: GateDirection }, actorId: string) {
    const siteId = await this.site.getId();
    const code = assertCode(input.code, 'gate');
    const name = cleanName(input.name, 'gate');

    try {
      return await this.prisma.$transaction(async (tx) => {
        const created = await tx.gate.create({
          data: { siteId, code, name, direction: input.direction },
          select: GATE,
        });
        await this.audit.record({
          client: tx,
          actorId,
          action: 'GATE_CREATED',
          targetType: 'gate',
          targetId: created.id,
          detail: { code, name, direction: created.direction },
        });
        return created;
      });
    } catch (error) {
      conflictOn(error, `A gate with code "${code}" already exists`);
    }
  }

  /**
   * TERM-1: the card terminal as Paystack knows it, before it is saved. One it
   * does not know, or one of the other mode (test or live), is refused; no
   * answer saves nothing.
   */
  private async lookUpTerminal(id: string) {
    const terminal = this.gateways.terminal();
    const found = terminal.isConfigured() ? await terminal.terminal(id) : ({ kind: 'unknown' } as const);
    if (found.kind === 'not_found') throw new BadRequestException('Paystack has no card terminal with this id.');
    if (found.kind === 'unknown') {
      throw new ServiceUnavailableException(
        terminal.isConfigured() ? 'Paystack did not answer about this terminal. Nothing was saved; try again.' : 'The card terminal key is not set on this server. Nothing was saved.',
      );
    }
    if (found.domain !== terminal.mode()) throw new BadRequestException(`This card terminal is not a ${terminal.mode()} terminal, and the server is in ${terminal.mode()} mode.`);
    return found;
  }

  /** Rename, take out of service, or (TERM-1) set a booth's card terminal. Code and direction never change. */
  async updateGate(id: string, input: { name?: string; isActive?: boolean; cardTerminalId?: string | null }, actorId: string) {
    const siteId = await this.site.getId();
    const data: { name?: string; isActive?: boolean; cardTerminalId?: string | null; cardTerminalName?: string | null } = {};
    // Paystack's word for the terminal ("active"...), for this answer only: it is not stored, it would go stale.
    let terminalStatus: string | null = null;
    if (input.name !== undefined) data.name = cleanName(input.name, 'gate');
    if (input.isActive !== undefined) data.isActive = input.isActive;
    if (input.cardTerminalId !== undefined) {
      const terminalId = input.cardTerminalId;
      const gate = await this.prisma.gate.findFirst({ where: { id, siteId }, select: { direction: true } });
      if (!gate) throw new NotFoundException('Unknown gate at this site');
      if (terminalId !== null && gate.direction !== 'BOOTH') throw new BadRequestException('Only a payment booth has a card terminal.');
      data.cardTerminalId = terminalId;
      const found = terminalId === null ? null : await this.lookUpTerminal(terminalId);
      data.cardTerminalName = found?.name ?? null;
      terminalStatus = found?.status ?? null;
    }

    return this.prisma.$transaction(async (tx) => {
      const before = await tx.gate.findFirst({ where: { id, siteId }, select: GATE });
      if (!before) throw new NotFoundException('Unknown gate at this site');
      const after = await tx.gate.update({ where: { id }, data, select: GATE });

      const changed = changes(before, after, ['name', 'isActive']);
      const terminal = changes(
        { terminalId: before.cardTerminalId, terminalName: before.cardTerminalName },
        { terminalId: after.cardTerminalId, terminalName: after.cardTerminalName },
        ['terminalId', 'terminalName'],
      );
      if (Object.keys(changed).length === 0 && Object.keys(terminal).length === 0) throw new BadRequestException('Nothing to change');
      const record = (action: 'GATE_UPDATED' | 'GATE_TERMINAL_CHANGED', what: typeof changed) =>
        this.audit.record({ client: tx, actorId, action, targetType: 'gate', targetId: id, detail: { code: after.code, ...what } });
      if (Object.keys(changed).length > 0) await record('GATE_UPDATED', changed);
      if (Object.keys(terminal).length > 0) await record('GATE_TERMINAL_CHANGED', terminal);
      return input.cardTerminalId === undefined ? after : { ...after, cardTerminalStatus: terminalStatus };
    }).catch((error) => conflictOn(error, 'Another booth already uses this card terminal'));
  }
}
