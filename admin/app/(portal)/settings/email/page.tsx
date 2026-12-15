import { api } from '@/lib/api';
import { lagosTime } from '@/lib/config-types';
import { EMAIL_STATUS_LABELS, MAIL_DELIVERY_TEXT, type EmailStatus, type MailDelivery } from '@/lib/passes-types';
import { Card } from '../form-bits';
import { TestEmailForm } from './test-email-form';

export const metadata = { title: 'Test email · QR Parking Admin' };

interface TestStatus {
  mailDelivery: MailDelivery;
  domain: string | null;
  allowedCount: number;
  perAdminPerHour: number;
  perSitePerDay: number;
  last: { status: EmailStatus; at: string; error: string | null } | null;
}

/**
 * PASS-2c: "Send test email". Written new. ONE fixed message, with no pass,
 * no link and no token, to one address on our own sending domain (or one the
 * server administrator allowed). Limited, audited, and honest about the
 * answer: sent (accepted by SendGrid; delivery is its next event), refused,
 * or off.
 */
export default async function TestEmailPage() {
  const status = await api<TestStatus>('/admin/mail/test');
  if (!status.ok) return <p className="rounded-md bg-bad-wash px-3 py-2 text-sm text-bad">{status.message}</p>;
  const s = status.data;
  const notice = MAIL_DELIVERY_TEXT[s.mailDelivery];
  return (
    <Card
      title="Send test email"
      description={`One fixed test message, or the renewal reminder with sample data; nothing about any pass. At most ${s.perAdminPerHour} an hour for you and ${s.perSitePerDay} a day for the market. Every send is in the audit log.`}
    >
      {notice ? <p className="mb-3 text-sm text-pending" data-testid="mail-delivery">{notice}</p> : null}
      <p className="mb-3 text-sm">
        It goes only to an address on our sending domain{s.domain ? <> (<span className="font-mono">@{s.domain}</span>)</> : ''}
        {s.allowedCount > 0 ? `, or to one of the ${s.allowedCount} address${s.allowedCount === 1 ? '' : 'es'} the server administrator allowed` : ''}.
      </p>
      <dl className="mb-4 grid grid-cols-[9rem_1fr] gap-y-1 text-sm" data-testid="last-test">
        <dt className="text-ink-soft">Last test email</dt>
        <dd>{s.last ? <>{EMAIL_STATUS_LABELS[s.last.status]} <span className="ml-2 text-ink-soft">{lagosTime(s.last.at)}</span></> : 'none yet'}</dd>
      </dl>
      <TestEmailForm />
    </Card>
  );
}
