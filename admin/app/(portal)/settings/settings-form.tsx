'use client';

import { useActionState } from 'react';
import { updateSettings, type ActionState } from '@/lib/config-actions';
import { lagosTime, naira, type Settings } from '@/lib/config-types';
import { Card, Feedback, Field, SubmitButton } from './form-bits';

/**
 * Site name, the two ticket lines, the payment window; the card gateway,
 * Paystack mode and Monnify mode read-only (PAY-2).
 * Adapted from eparking admin/app/(portal)/settings/site-config-form.tsx
 * (359c0c1): qrpark's settings only (no buffer, debounce, passes or overrides).
 */
export function SettingsForm({ settings }: { settings: Settings }) {
  const [state, action] = useActionState<ActionState, FormData>(updateSettings, {});
  // Remount on new stored values: defaultValue applies only on mount.
  const signature = JSON.stringify(settings);

  return (
    <form key={signature} action={action} className="space-y-6">
      <Card title="Site" description="The market's name, shown in the apps and on the ticket when no organisation name is set.">
        <Field label="Site name" name="displayName" defaultValue={settings.displayName} hint="1 to 100 characters." required />
      </Card>

      <Card
        title="Printed on the ticket"
        description="The brand line between the GSD and AIC logos, and the contact line beneath it. Empty uses the site name and prints no contact line."
      >
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Organisation name" name="receiptOrgName" defaultValue={settings.receiptOrgName ?? ''} hint="Up to 120 characters." />
          <Field label="Contact line" name="receiptContactLine" defaultValue={settings.receiptContactLine ?? ''} hint="Up to 120 characters." />
        </div>
      </Card>

      <Card title="Online payments" description="How long an online payment that has not finished blocks the booth operator from starting another.">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Payment window, Paystack card (minutes)" name="paymentWindowMinutes" type="number" defaultValue={settings.paymentWindowMinutes} hint="1 to 30." required />
          <Field
            label="Payment window, Monnify card or transfer (minutes)"
            name="transferWindowMinutes"
            type="number"
            defaultValue={settings.transferWindowMinutes}
            hint="5 to 40. A transfer takes longer than a card; Monnify keeps the account open for 40 minutes, and a payment is still checked until 45."
            required
          />
          <Field
            label="Paystack mode"
            name="paystackModeDisplay"
            defaultValue={settings.paystackMode}
            disabled
            hint="Read-only: set by the backend's environment. Test keys only until go-live is approved."
          />
          <Field
            label="Card gateway for new payments"
            name="paymentProviderDisplay"
            defaultValue={settings.paymentProvider === 'monnify' ? 'Monnify' : 'Paystack'}
            disabled
            hint="Read-only: set by the backend's environment (PAYMENT_PROVIDER). Each payment stays with the gateway it started on."
          />
          <Field
            label="Monnify mode"
            name="monnifyModeDisplay"
            defaultValue={settings.monnifyMode}
            disabled
            hint="Read-only: set by the backend's environment. Sandbox keys only until go-live is approved."
          />
        </div>
      </Card>

      <Card title="Passes" description="The lowest amount an admin may type for a pass period. Empty turns the minimum off (any positive amount).">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="Pass minimum amount (₦)"
            name="passMinAmount"
            defaultValue={settings.passMinAmountKobo === null ? '' : naira(settings.passMinAmountKobo)}
            hint={settings.passMinAmountKobo === null ? 'Off.' : 'On: a lower amount is refused when a pass is created, renewed or its amount changed.'}
          />
        </div>
      </Card>

      <p className="text-xs text-ink-soft">Last changed {lagosTime(settings.updatedAt)} (Lagos time). Every change is in the audit log.</p>
      <Feedback state={state} />
      <SubmitButton pendingLabel="Saving…">Save settings</SubmitButton>
    </form>
  );
}
