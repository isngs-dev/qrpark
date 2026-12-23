'use client';

import Link from 'next/link';
import { useActionState } from 'react';
import type { ActionState } from '@/lib/config-actions';
import type { Gate, Settings } from '@/lib/config-types';
import { saveCustomerCode, setTerminalSwitch } from '@/lib/terminal-actions';
import { TERMINAL_SETTLES_TO, boothTerminalsLabel, switchOnBlock } from '@/lib/terminal-types';
import { Pill } from '../../ui';
import { Card, Feedback, Field, SubmitButton } from '../form-bits';

/**
 * TERM-1: "Card on terminal". Two forms, each saving one thing: the switch
 * (off by default) and the Paystack customer code. The mode and whether a key
 * is set are the server's, shown only; there is no field for either. Each
 * booth's terminal is on the Locations tab, on the booth's own row.
 */
export function TerminalForm({ settings, gates }: { settings: Settings; gates: Gate[] }) {
  const [switchState, switchAction] = useActionState<ActionState, FormData>(setTerminalSwitch, {});
  const [codeState, codeAction] = useActionState<ActionState, FormData>(saveCustomerCode, {});
  const live = settings.terminalMode === 'live';
  const on = settings.terminalPaymentsEnabled;
  const block = on ? null : switchOnBlock(settings);
  const fact = (label: string, value: React.ReactNode) => (
    <div>
      <dt className="text-xs font-medium text-ink-soft">{label}</dt>
      <dd className="mt-1 text-sm text-ink">{value}</dd>
    </div>
  );

  return (
    <>
      <Card
        title="Card on terminal"
        description="The booth operator sends the ticket's fee to the booth's own Paystack terminal, and the customer pays there. A ticket is PAID only when Paystack confirms it to the server."
      >
        <dl className="grid gap-4 sm:grid-cols-3">
          {fact('Card on terminal', on ? <Pill tone="good">On</Pill> : <Pill tone="pending">Off</Pill>)}
          {fact(
            'Mode (set on the server)',
            live ? <Pill tone="bad">LIVE: real money</Pill> : settings.terminalMode === 'test' ? 'TEST: no real money' : 'Not known',
          )}
          {fact('Key (set on the server)', settings.terminalKeySet ? 'Set' : 'Not set')}
        </dl>
        <p className="mt-4 text-sm text-ink">
          {boothTerminalsLabel(gates)}{' '}
          <Link href="/settings/locations" className="text-accent underline">Set each booth&apos;s terminal in Locations</Link>
        </p>
        <form action={switchAction} className="mt-4 space-y-3">
          <input type="hidden" name="enabled" value={on ? 'off' : 'on'} />
          {block ? <p className="text-sm text-ink-soft">{block}</p> : null}
          {live && !on && !block ? (
            <p className="rounded-md bg-bad-wash px-3 py-2 text-sm text-bad">The terminals are LIVE: once this is on, customers&apos; cards are really charged.</p>
          ) : null}
          <Feedback state={switchState} />
          <SubmitButton disabled={block !== null} variant={on ? 'quiet' : 'primary'}>{on ? 'Switch off' : 'Switch on'}</SubmitButton>
        </form>
        <p className="mt-3 text-xs text-ink-soft">
          Off stops new terminal payments at once. A payment already sent is still checked and recorded. Cash and Pay online are not affected
          {live ? ', except that Pay online with test keys is refused while the terminals are LIVE' : ''}.
        </p>
      </Card>

      <Card title="Paystack customer" description="Every terminal payment is requested for one walk-in customer, kept in E-Parking Solution's Paystack account. It is a code, not a secret.">
        <form key={settings.terminalCustomerCode ?? ''} action={codeAction} className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label="Customer code"
              name="terminalCustomerCode"
              defaultValue={settings.terminalCustomerCode ?? ''}
              hint="From Paystack, Customers: it starts with CUS_. It cannot be removed while Card on terminal is on."
            />
          </div>
          <Feedback state={codeState} />
          <SubmitButton>Save customer code</SubmitButton>
        </form>
      </Card>

      <p className="text-xs text-ink-soft">{TERMINAL_SETTLES_TO} Every change here is in the audit log.</p>
    </>
  );
}
