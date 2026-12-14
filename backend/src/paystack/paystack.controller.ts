import { Controller, Headers, HttpCode, Post, Req, UnauthorizedException } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { Public } from '../auth/auth.guard';
import { SettlementService } from '../payments/settlement.service';
import { PrismaService } from '../prisma.service';
import { SiteService } from '../site.service';
import { ReconciliationService } from '../jobs/reconciliation.service';
import { PublicThrottle } from '../monnify/public-throttle';
import { isValidPaystackSignature } from './paystack.signature';

/**
 * Paystack's webhook. Adapted from eparking backend/src/paystack/paystack.controller.ts;
 * the verify and lookup routes are not carried over (the jobs verify).
 */
@Controller('paystack')
export class PaystackController {
  constructor(
    private readonly settlement: SettlementService,
    private readonly prisma: PrismaService,
    private readonly site: SiteService,
    private readonly jobs: ReconciliationService,
    private readonly throttle: PublicThrottle,
  ) {}

  // Paystack cannot present a JWT. The signature IS the authentication.
  @Public()
  @Post('webhook')
  @HttpCode(200)
  async webhook(
    @Req() request: RawBodyRequest<Request>,
    @Headers('x-paystack-signature') signature: string | undefined,
  ) {
    // Signature first, over the exact bytes received, before anything in the
    // body is read. A bad or missing signature changes nothing.
    if (!isValidPaystackSignature(request.rawBody, signature, process.env.PAYSTACK_SECRET_KEY?.trim())) {
      throw new UnauthorizedException('Invalid Paystack signature');
    }

    const event = request.body as { event?: unknown; data?: Record<string, unknown> } | undefined;
    const data = event?.data;
    const reference = data?.reference;
    if (!data || typeof reference !== 'string') return { received: true };

    // PASS-2c: a PASS payment is never settled (nor failed) by a webhook body, Paystack's included:
    // the webhook only asks for a verify (once per reference per minute), and the verify answer decides.
    const pass = await this.prisma.payment.findFirst({
      where: { siteId: await this.site.getId(), reference, provider: 'PAYSTACK', passPeriodId: { not: null } },
      select: { reference: true, status: true },
    });
    if (pass) {
      if (event?.event === 'charge.success' && pass.status !== 'SUCCESS' && pass.status !== 'DUPLICATE' && (await this.throttle.firstVerify(pass.reference))) {
        await this.jobs.verifySoon(pass.reference);
      }
      return { received: true };
    }

    if (event?.event === 'charge.success') {
      // PAY-2: a Paystack answer settles only a payment started with Paystack.
      await this.settlement.settleSuccess(reference, data, 'webhook', 'PAYSTACK');
    } else if (event?.event === 'charge.failed') {
      await this.settlement.markFailed(reference, data, 'PAYSTACK');
    }
    // 200 once the signature checks out, whatever happened, so Paystack stops
    // retrying. An unknown reference changes nothing.
    return { received: true };
  }
}
