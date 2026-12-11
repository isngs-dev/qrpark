import { Controller, Get, Header, Headers, HttpCode, HttpException, Post, Query, Req, Res, UnauthorizedException } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request, Response } from 'express';
import { Public } from '../auth/auth.guard';
import { PrismaService } from '../prisma.service';
import { SiteService } from '../site.service';
import { ReconciliationService } from '../jobs/reconciliation.service';
import { isValidMonnifySignature } from './monnify.signature';
import { SettlementService } from '../payments/settlement.service';
import { nairaToKobo } from './money';
import { PublicThrottle } from './public-throttle';
import { PASS_RETURN_PAGE } from '../passes/pass-pay-page';

/**
 * PAY-2: Monnify's two public routes. Written new; the webhook follows
 * paystack/paystack.controller.ts.
 *
 * Neither ever marks a payment paid. Each can only ask for a VERIFY of one of
 * our own Monnify payments, through that payment's gateway (the delayed-check
 * path: ReconciliationService.verifyOne). Monnify's body, the redirect's query
 * parameters and any client callback are never trusted.
 *
 * Both are limited per address (PublicThrottle), and a reference that already
 * has a verify queued gets no second one.
 */

/** Our references only: QRP_ and 24 hex (tickets/ticket-codes.ts). Anything else is not looked up. */
const OUR_REFERENCE = /^QRP_[0-9a-f]{24}$/;

/** The one page the return route ever shows: the same for every reference, known or not. */
export const RETURN_PAGE =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<title>QR Parking</title></head><body style="font-family:sans-serif;padding:24px">' +
  '<h1 style="font-size:20px">Thank you</h1><p>Hand the device back to the booth operator. The booth screen shows whether the payment went through.</p>' +
  '</body></html>';

@Controller('monnify')
export class MonnifyController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly site: SiteService,
    private readonly jobs: ReconciliationService,
    private readonly throttle: PublicThrottle,
    private readonly settlement: SettlementService,
  ) {}

  /**
   * Where Monnify's checkout sends the customer. Its query (paymentReference,
   * transactionReference, paymentStatus) is a hint only: for one of our own
   * PENDING Monnify payments a verify is asked for, once; the page is the
   * same whatever the reference, so it reveals nothing.
   */
  @Public()
  @Get('return')
  @Header('Cache-Control', 'no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  async returned(@Req() request: Request, @Res() response: Response, @Query('paymentReference') reference: unknown) {
    if (!(await this.throttle.allow('return', request.ip ?? ''))) {
      response.status(429).type('html').send(RETURN_PAGE);
      return;
    }
    let page = RETURN_PAGE;
    if (typeof reference === 'string' && OUR_REFERENCE.test(reference)) {
      const siteId = await this.site.getId();
      const payment = await this.prisma.payment.findFirst({
        where: { siteId, reference, provider: 'MONNIFY' },
        select: { reference: true, status: true, passPeriodId: true },
      });
      // PASS-2: the holder of a pass link sees the pass page (no booth to go back to).
      if (payment?.passPeriodId) page = PASS_RETURN_PAGE;
      if (payment?.status === 'PENDING' && (await this.throttle.firstVerify(payment.reference))) {
        await this.jobs.verifySoon(payment.reference);
      }
    }
    response.status(200).type('html').send(page);
  }

  /**
   * Monnify's webhook (sent signed in production only; sandbox sends none
   * signed). Address limit and optional allow-list, then the signature over
   * the exact bytes received, before anything in the body is read. A good
   * signature still settles nothing: SUCCESSFUL_TRANSACTION only asks for a
   * verify of our payment, through Monnify's query API.
   */
  @Public()
  @Post('webhook')
  @HttpCode(200)
  async webhook(@Req() request: RawBodyRequest<Request>, @Headers('monnify-signature') signature: string | undefined) {
    if (!(await this.throttle.allow('webhook', request.ip ?? ''))) throw new HttpException('Too many requests', 429);
    const allowed = (process.env.MONNIFY_WEBHOOK_IPS ?? '').split(',').map((a) => a.trim()).filter(Boolean);
    if (allowed.length > 0 && !allowed.includes(request.ip ?? '')) throw new UnauthorizedException('Not an allowed address');
    if (!isValidMonnifySignature(request.rawBody, signature, process.env.MONNIFY_SECRET_KEY?.trim())) {
      throw new UnauthorizedException('Invalid Monnify signature');
    }

    const event = request.body as { eventType?: unknown; eventData?: Record<string, unknown> } | undefined;
    const reference = event?.eventData?.paymentReference;
    if (event?.eventType === 'SUCCESSFUL_TRANSACTION' && typeof reference === 'string' && OUR_REFERENCE.test(reference)) {
      const siteId = await this.site.getId();
      const payment = await this.prisma.payment.findFirst({
        where: { siteId, reference, provider: 'MONNIFY', status: { in: ['PENDING', 'ABANDONED', 'FAILED'] } },
        select: { reference: true },
      });
      if (payment && (await this.throttle.firstVerify(payment.reference))) {
        await this.jobs.verifySoon(payment.reference);
      }
    }
    // TRANSFER-1: a signed REJECTED_PAYMENT for one of our Monnify payments
    // may ONLY create an attention row (SettlementService.noteRejected): it
    // never changes a payment's status or amount and never asks for a settle.
    if (event?.eventType === 'REJECTED_PAYMENT' && typeof reference === 'string' && OUR_REFERENCE.test(reference)) {
      const source = event.eventData?.paymentSourceInformation as Record<string, unknown> | undefined;
      await this.settlement.noteRejected(reference, nairaToKobo(source?.amountPaid));
    }
    // 200 once the signature checks out, so Monnify stops retrying.
    return { received: true };
  }
}
