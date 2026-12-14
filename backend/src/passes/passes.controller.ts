import { Body, Controller, Get, Headers, HttpCode, Param, Patch, Post, Query, Req, Res } from '@nestjs/common';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import type { Request, Response } from 'express';
import { CurrentActor, Roles, type Actor } from '../auth/auth.guard';
import { MAX_KOBO } from '../config/config-rules';
import { DEVICE_ID } from '../device-id';
import { MAX_CANCEL_REASON } from './pass-rules';
import { PassesService, type PassListFilter } from './passes.service';
import { PassVisitsService } from './pass-visits.service';
import { MAX_REVOKE_NOTE, PassLinksService } from './pass-links.service';
import { ReceiptMailService } from '../mail/receipt-mail.service';
import { MAX_STOP_NOTE, PassDeskService } from './pass-desk.service';

/**
 * PASS-1: passes in the Admin Portal (docs/api.md, "Admin: passes"). ADMIN
 * only, every route. Pass amounts come from the admin here and nowhere else.
 */

const present = (field: string) => ValidateIf((o: Record<string, unknown>) => o[field] !== undefined);

class CreateCustomerCategoryDto {
  @IsString() @MaxLength(32) code!: string;
  @IsString() @MaxLength(100) name!: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(12) @IsInt({ each: true }) @Min(1, { each: true }) @Max(24, { each: true })
  allowedMonths!: number[];
  @IsBoolean() receiptRequired!: boolean;
}

class UpdateCustomerCategoryDto {
  @present('name') @IsString() @MaxLength(100) name?: string;
  @present('allowedMonths') @IsArray() @ArrayMinSize(1) @ArrayMaxSize(12) @IsInt({ each: true }) @Min(1, { each: true }) @Max(24, { each: true })
  allowedMonths?: number[];
  @present('receiptRequired') @IsBoolean() receiptRequired?: boolean;
  @present('isActive') @IsBoolean() isActive?: boolean;
}

class ListQuery {
  @IsOptional() @IsIn(['all', 'unpaid', 'link', 'sticker', 'active', 'expiring', 'expired', 'cancelled', 'everything'])
  state?: PassListFilter;
  @IsOptional() @IsString() @MaxLength(100) q?: string;
}

class CreatePassDto {
  @IsString() @MaxLength(200) holderName!: string;
  @IsString() @MaxLength(40) phone!: string;
  @IsString() @MaxLength(254) email!: string;
  @IsString() @MaxLength(40) plate!: string;
  @IsUUID() vehicleCategoryId!: string;
  @IsUUID() customerCategoryId!: string;
  @IsInt() @Min(1) @Max(24) months!: number;
  // A positive whole number of kobo (the portal converts naira text to kobo without floating point).
  @IsInt() @Min(1) @Max(MAX_KOBO) amountKobo!: number;
  @IsOptional() @IsUUID() receiptFileId?: string;
}

class RenewalDto {
  @IsInt() @Min(1) @Max(24) months!: number;
  @IsInt() @Min(1) @Max(MAX_KOBO) amountKobo!: number;
}

class AmountDto {
  @IsInt() @Min(1) @Max(MAX_KOBO) amountKobo!: number;
}

class CashDto {
  @IsString() @Matches(/^[A-Za-z0-9_-]{8,100}$/, { message: 'idempotencyKey must be 8-100 letters, digits, - or _' })
  idempotencyKey!: string;
}

class RevokeLinkDto {
  @IsOptional() @IsString() @MaxLength(MAX_REVOKE_NOTE + 50) note?: string;
}

/** PASS-2c: the desk's key, one per drawing of the pass page. No amount: the backend takes the period's. */
class PayNowDto {
  @IsString() @Matches(/^[A-Za-z0-9_-]{8,100}$/, { message: 'idempotencyKey must be 8-100 letters, digits, - or _' })
  idempotencyKey!: string;
}

class StopCheckoutDto {
  @IsOptional() @IsString() @MaxLength(MAX_STOP_NOTE + 50) note?: string;
}

class CancelDto {
  @IsString() @MaxLength(MAX_CANCEL_REASON + 50) reason!: string;
}

/** The portal's server sends no device id; an admin's actions are recorded as from the portal. */
function portalDevice(header: string | undefined): string {
  return typeof header === 'string' && DEVICE_ID.test(header) ? header : 'admin-portal';
}

@Controller('admin')
export class PassesController {
  constructor(
    private readonly passes: PassesService,
    private readonly visits: PassVisitsService,
    private readonly links: PassLinksService,
    private readonly receipts: ReceiptMailService,
    private readonly desk: PassDeskService,
  ) {}

  // ------------------------------------------------- customer categories

  @Roles('ADMIN')
  @Get('customer-categories')
  listCategories() {
    return this.passes.listCustomerCategories();
  }

  @Roles('ADMIN')
  @Post('customer-categories')
  createCategory(@Body() body: CreateCustomerCategoryDto, @CurrentActor() actor: Actor) {
    return this.passes.createCustomerCategory(body, actor.id);
  }

  @Roles('ADMIN')
  @Patch('customer-categories/:id')
  updateCategory(@Param('id') id: string, @Body() body: UpdateCustomerCategoryDto, @CurrentActor() actor: Actor) {
    return this.passes.updateCustomerCategory(id, body, actor.id);
  }

  // ------------------------------------------------------------ receipts

  /** The image itself is the body (app.setup.ts reads it raw, 5 MB at most). */
  @Roles('ADMIN')
  @Post('pass-receipts')
  uploadReceipt(@Req() req: Request, @CurrentActor() actor: Actor) {
    return this.passes.uploadReceipt(req.body, actor.id);
  }

  // -------------------------------------------------------------- passes

  @Roles('ADMIN')
  @Get('passes')
  list(@Query() q: ListQuery) {
    return this.passes.list(q.state ?? 'all', q.q);
  }

  @Roles('ADMIN')
  @Post('passes')
  create(@Body() body: CreatePassDto, @CurrentActor() actor: Actor) {
    return this.passes.create(body, actor.id);
  }

  @Roles('ADMIN')
  @Get('passes/:id')
  async get(@Param('id') id: string) {
    const pass = await this.passes.get(id);
    // PASS-3: whether it is inside now, and its latest 50 visits.
    return { ...pass, ...(await this.visits.forPass(pass.id)) };
  }

  /**
   * The receipt image: never shown inline by the browser's guess (nosniff),
   * always as a download, never cached. Every call is audited.
   */
  @Roles('ADMIN')
  @Get('passes/:id/receipt')
  async receipt(@Param('id') id: string, @CurrentActor() actor: Actor, @Res() res: Response) {
    const file = await this.passes.readReceipt(id, actor.id);
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.status(200).end(file.bytes);
  }

  @Roles('ADMIN')
  @Post('passes/:id/renewals')
  renew(@Param('id') id: string, @Body() body: RenewalDto, @CurrentActor() actor: Actor) {
    return this.passes.openRenewal(id, body, actor.id);
  }

  @Roles('ADMIN')
  @Patch('passes/:id/periods/:periodId')
  amount(@Param('id') id: string, @Param('periodId') periodId: string, @Body() body: AmountDto, @CurrentActor() actor: Actor) {
    return this.passes.setAmount(id, periodId, body.amountKobo, actor.id);
  }

  /** 201 the first time; 200 with created:false for a repeated key. */
  @Roles('ADMIN')
  @Post('passes/:id/periods/:periodId/cash')
  async cash(
    @Param('id') id: string,
    @Param('periodId') periodId: string,
    @Body() body: CashDto,
    @CurrentActor() actor: Actor,
    @Headers('x-device-id') device: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.passes.confirmCash(id, periodId, body.idempotencyKey, actor.id, portalDevice(device));
    if (!result.created) res.status(200);
    return result;
  }

  /**
   * PASS-2: email the holder a payment link for this period (a live one is
   * replaced). 201 with the pass and what the mail service said. The token is
   * never in this answer: only the email carries it.
   */
  @Roles('ADMIN')
  @Post('passes/:id/periods/:periodId/link')
  sendLink(@Param('id') id: string, @Param('periodId') periodId: string, @CurrentActor() actor: Actor) {
    return this.links.send(id, periodId, actor.id);
  }

  /** PASS-2: stop the period's live link at once (an expired one too), with an optional note. */
  @Roles('ADMIN')
  @Post('passes/:id/periods/:periodId/link/revoke')
  @HttpCode(200)
  revokeLink(@Param('id') id: string, @Param('periodId') periodId: string, @Body() body: RevokeLinkDto, @CurrentActor() actor: Actor) {
    return this.links.revoke(id, periodId, actor.id, body.note);
  }

  /**
   * PASS-2c: "Pay by card or bank transfer now". A link shown at the desk (no
   * email) and the gateway checkout, at once. The token is in this answer only
   * (never cached); the portal draws its QR and forgets it.
   */
  @Roles('ADMIN')
  @Post('passes/:id/periods/:periodId/pay-now')
  payNow(
    @Param('id') id: string,
    @Param('periodId') periodId: string,
    @Body() body: PayNowDto,
    @CurrentActor() actor: Actor,
    @Headers('x-device-id') device: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    res.setHeader('Cache-Control', 'no-store');
    return this.desk.payNow(id, periodId, actor.id, portalDevice(device), body.idempotencyKey);
  }

  /** PASS-2c: "Check payment now": one verify of the period's online payment, now. Changes nothing itself. */
  @Roles('ADMIN')
  @Post('passes/:id/periods/:periodId/check-payment')
  @HttpCode(200)
  checkPayment(@Param('id') id: string, @Param('periodId') periodId: string, @CurrentActor() actor: Actor, @Headers('x-device-id') device: string | undefined) {
    return this.desk.checkNow(id, periodId, actor.id, portalDevice(device));
  }

  /** PASS-2c: "Stop this checkout": its gateway is asked first; only an unpaid answer stops it. */
  @Roles('ADMIN')
  @Post('passes/:id/periods/:periodId/checkout/stop')
  @HttpCode(200)
  stopCheckout(
    @Param('id') id: string,
    @Param('periodId') periodId: string,
    @Body() body: StopCheckoutDto,
    @CurrentActor() actor: Actor,
    @Headers('x-device-id') device: string | undefined,
  ) {
    return this.desk.stop(id, periodId, actor.id, portalDevice(device), body.note);
  }

  /** PASS-2b: queue the period's receipt email again (it FAILED, BOUNCED, DROPPED, was not sent, or got no answer). Audited. */
  @Roles('ADMIN')
  @Post('passes/:id/periods/:periodId/receipt-email')
  async resendReceipt(@Param('id') id: string, @Param('periodId') periodId: string, @CurrentActor() actor: Actor) {
    await this.receipts.resend(id, periodId, actor.id);
    return this.passes.get(id);
  }

  @Roles('ADMIN')
  @Post('passes/:id/cancel')
  @HttpCode(200)
  cancel(@Param('id') id: string, @Body() body: CancelDto, @CurrentActor() actor: Actor) {
    return this.passes.cancel(id, body.reason, actor.id);
  }

  /** The sticker: refused (409) for a pass not paid. The QR token is in this answer only; never cached. */
  @Roles('ADMIN')
  @Post('passes/:id/sticker')
  @HttpCode(200)
  async sticker(@Param('id') id: string, @CurrentActor() actor: Actor, @Res({ passthrough: true }) res: Response) {
    res.setHeader('Cache-Control', 'no-store');
    return this.passes.sticker(id, actor.id);
  }
}
