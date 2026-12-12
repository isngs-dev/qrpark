import { Controller, HttpCode, HttpException, Logger, Post, Req, UnauthorizedException, type RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { Public } from '../auth/auth.guard';
import { PublicThrottle } from '../monnify/public-throttle';
import { PrismaService } from '../prisma.service';
import { SiteService } from '../site.service';
import {
  EMAIL_STATUS_RANK,
  SENDGRID_EVENT_STATUS,
  SENDGRID_SIGNATURE_HEADER,
  SENDGRID_TIMESTAMP_HEADER,
  isValidSendGridSignature,
  sendGridPublicKey,
} from './sendgrid-events';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_EVENTS = 1000;

/**
 * PASS-2b: POST /sendgrid/events, SendGrid's Signed Event Webhook. Written new.
 *
 * Limited per address like the Monnify webhook. The signature is checked over
 * the RAW body and the timestamp BEFORE anything in the body is read; no key
 * configured, unsigned, wrong key, altered body or a stale timestamp -> 401
 * and nothing changes. Then each event names our email_message by
 * custom_args.m (a top-level key in SendGrid's events); its status moves only
 * up the rank (sendgrid-events.ts) and last_event_at is set on the database
 * clock. The address, reason and every other field are never stored or logged.
 */
@Controller('sendgrid')
export class SendGridEventsController {
  private readonly logger = new Logger(SendGridEventsController.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly site: SiteService,
    private readonly throttle: PublicThrottle,
  ) {}

  @Public()
  @Post('events')
  @HttpCode(200)
  async events(@Req() request: RawBodyRequest<Request>) {
    if (!(await this.throttle.allow('sendgrid-events', request.ip ?? ''))) throw new HttpException('Too many requests', 429);
    const key = sendGridPublicKey(process.env.SENDGRID_EVENT_PUBLIC_KEY);
    const signature = request.headers[SENDGRID_SIGNATURE_HEADER];
    const timestamp = request.headers[SENDGRID_TIMESTAMP_HEADER];
    const ok = isValidSendGridSignature(
      key,
      request.rawBody,
      typeof signature === 'string' ? signature : undefined,
      typeof timestamp === 'string' ? timestamp : undefined,
      Math.floor(Date.now() / 1000),
    );
    if (!ok) throw new UnauthorizedException('Invalid SendGrid signature');

    let events: unknown;
    try {
      events = JSON.parse(request.rawBody!.toString('utf8'));
    } catch {
      return { ok: true, applied: 0 };
    }
    if (!Array.isArray(events)) return { ok: true, applied: 0 };
    const siteId = await this.site.getId();
    let applied = 0;
    let ignored = 0;
    for (const event of events.slice(0, MAX_EVENTS)) {
      const e = event as Record<string, unknown> | null;
      const status = typeof e?.event === 'string' ? SENDGRID_EVENT_STATUS[e.event] : undefined;
      const ref = e?.m;
      if (!status || typeof ref !== 'string' || !UUID.test(ref)) {
        ignored += 1;
        continue;
      }
      const lower = Object.entries(EMAIL_STATUS_RANK).filter(([, rank]) => rank <= EMAIL_STATUS_RANK[status]).map(([s]) => s);
      const changed = await this.prisma.$executeRaw`
        UPDATE email_message SET status = ${status}::email_status, last_event_at = now(), updated_at = now()
         WHERE id = ${ref}::uuid AND site_id = ${siteId}::uuid AND status::text = ANY(${lower}::text[])`;
      if (changed === 1) applied += 1;
      else ignored += 1;
      if (e?.event === 'spamreport' || e?.event === 'spam report') this.logger.warn(`Mail ${ref}: the holder reported it as spam`);
    }
    this.logger.log(`SendGrid events: ${applied} applied, ${ignored} ignored`);
    return { ok: true, applied };
  }
}
