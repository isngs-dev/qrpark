import { Body, Controller, Get, HttpCode, HttpException, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { Public } from '../auth/auth.guard';
import { PublicThrottle } from '../monnify/public-throttle';
import { PassPayService } from './pass-pay.service';
import { PAY_CSP, PAY_CSS, PAY_HTML, PAY_JS } from './pass-pay-page';

/**
 * PASS-2: the public pay page and its two calls (no login). Written new.
 *
 * Every answer: no-store, no-referrer, nosniff, no framing. The POST bodies
 * carry the token; Nest logs no bodies, and nothing here logs or echoes one.
 * Limits per client address (Redis, fail closed): see PUBLIC_LIMITS.
 */
@Controller()
export class PassPayController {
  constructor(
    private readonly pay: PassPayService,
    private readonly throttle: PublicThrottle,
  ) {}

  private static headers(res: Response) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', PAY_CSP);
  }

  @Public()
  @Get('pay')
  page(@Res() res: Response) {
    PassPayController.headers(res);
    res.status(200).type('html').send(PAY_HTML);
  }

  @Public()
  @Get('pay.js')
  script(@Res() res: Response) {
    PassPayController.headers(res);
    res.status(200).type('application/javascript').send(PAY_JS);
  }

  @Public()
  @Get('pay.css')
  style(@Res() res: Response) {
    PassPayController.headers(res);
    res.status(200).type('text/css').send(PAY_CSS);
  }

  /** Read-only for the payment: never opens a checkout. */
  @Public()
  @Post('pass-pay/view')
  @HttpCode(200)
  async view(@Req() req: Request, @Res({ passthrough: true }) res: Response, @Body() body: unknown) {
    PassPayController.headers(res);
    if (!(await this.throttle.allow('pay-view', req.ip ?? ''))) throw new HttpException('Too many requests', 429);
    return this.pay.view((body as { token?: unknown } | undefined)?.token);
  }

  /** The Pay button: the only call that may open a Monnify checkout. */
  @Public()
  @Post('pass-pay/checkout')
  @HttpCode(200)
  async checkout(@Req() req: Request, @Res({ passthrough: true }) res: Response, @Body() body: unknown) {
    PassPayController.headers(res);
    if (!(await this.throttle.allow('pay-checkout', req.ip ?? ''))) throw new HttpException('Too many requests', 429);
    return this.pay.checkout((body as { token?: unknown } | undefined)?.token);
  }
}
