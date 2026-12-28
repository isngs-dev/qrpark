import { Body, Controller, Get, Headers, HttpCode, Param, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import { IsBoolean, IsIn, IsOptional, IsString, Matches, MaxLength, ValidateIf } from 'class-validator';
import { CurrentActor, Roles, type Actor } from '../auth/auth.guard';
import { deviceRef } from '../device-id';
import { PaymentsService } from './payments.service';
import { TerminalPaymentsService } from './terminal-payments.service';
import { IDEMPOTENCY_KEY_PATTERN } from './idempotency';

/**
 * Payment operators at a booth: cash, card, and polling a card payment.
 * See docs/api.md, "Booth". Messages name fields, never their values: no 400
 * here echoes a scanned token.
 */

class BoothPaymentDto {
  @ValidateIf((o: BoothPaymentDto) => o.token !== undefined)
  @IsString({ message: 'token must be text' }) @MaxLength(2048, { message: 'token is too long' })
  token?: string;

  @ValidateIf((o: BoothPaymentDto) => o.ticketId !== undefined)
  @IsString({ message: 'ticketId must be text' }) @MaxLength(64, { message: 'ticketId is too long' })
  ticketId?: string;

  @IsString() @Matches(IDEMPOTENCY_KEY_PATTERN, { message: 'idempotencyKey must be 16-100 of A-Z a-z 0-9 _ -' })
  idempotencyKey!: string;
}

class TerminalPaymentDto extends BoothPaymentDto {
  /** TERM-2: the booth app opens Paystack's app itself, so nothing is pushed. Without it: pushed. */
  @ValidateIf((o: TerminalPaymentDto) => o.via !== undefined)
  @IsIn(['app'], { message: 'via must be app' })
  via?: 'app';
}

class CancelDto {
  /** Only counts when Paystack could not be reached. */
  @IsOptional() @IsBoolean({ message: 'force must be true or false' })
  force?: boolean;
}

@Controller('payments')
export class PaymentsController {
  constructor(
    private readonly payments: PaymentsService,
    private readonly terminals: TerminalPaymentsService,
  ) {}

  /** 201 for a new payment, 200 for a repeat of the same idempotency key. */
  @Roles('PAYMENT_OPERATOR')
  @Post('cash')
  async cash(
    @Body() body: BoothPaymentDto,
    @Headers('x-device-id') device: string | undefined,
    @CurrentActor() actor: Actor,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { created, payment } = await this.payments.cash(actor, body, deviceRef(device));
    res.status(created ? 201 : 200);
    return payment;
  }

  /** 201 for a new payment, 200 for a repeat of the same idempotency key. */
  @Roles('PAYMENT_OPERATOR')
  @Post('card')
  async card(
    @Body() body: BoothPaymentDto,
    @Headers('x-device-id') device: string | undefined,
    @CurrentActor() actor: Actor,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { created, payment } = await this.payments.startCard(actor, body, deviceRef(device));
    res.status(created ? 201 : 200);
    return payment;
  }

  /** TERM-1: "Card on terminal". 201 for a new payment, 200 for a repeat of the same idempotency key. */
  @Roles('PAYMENT_OPERATOR')
  @Post('terminal')
  async terminal(
    @Body() body: TerminalPaymentDto,
    @Headers('x-device-id') device: string | undefined,
    @CurrentActor() actor: Actor,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { created, payment } = await this.terminals.start(actor, body, deviceRef(device));
    res.status(created ? 201 : 200);
    return payment;
  }

  /** TERM-1: "Send again": the same request to the same terminal. */
  @Roles('PAYMENT_OPERATOR')
  @Post(':id/terminal/resend')
  @HttpCode(200)
  resend(@Param('id') id: string, @CurrentActor() actor: Actor) {
    return this.terminals.resend(actor, id);
  }

  /** TERM-2: the operator is back from Paystack's app: ask Paystack now, not at the next tick of the timer. */
  @Roles('PAYMENT_OPERATOR')
  @Post(':id/terminal/check')
  @HttpCode(200)
  check(@Param('id') id: string, @CurrentActor() actor: Actor) {
    return this.terminals.check(actor, id);
  }

  /** TERM-1: what this booth can offer, and this operator's open or just-ended terminal payment. Before ':id'. */
  @Roles('PAYMENT_OPERATOR')
  @Get('options')
  options(@CurrentActor() actor: Actor) {
    return this.terminals.options(actor);
  }

  /**
   * Cancel the caller's own PENDING card payment (docs/api.md). Always 200
   * with the outcome, except: 404 not theirs, 409 too early or succeeded,
   * 503 Paystack unreachable without force.
   */
  @Roles('PAYMENT_OPERATOR')
  @Post(':id/cancel')
  @HttpCode(200)
  cancel(@Param('id') id: string, @Body() body: CancelDto, @CurrentActor() actor: Actor) {
    return this.payments.cancel(actor, id, body?.force === true);
  }

  @Roles('PAYMENT_OPERATOR')
  @Get(':id')
  get(@Param('id') id: string, @CurrentActor() actor: Actor) {
    return this.payments.get(actor, id);
  }
}
