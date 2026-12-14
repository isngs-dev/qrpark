import Link from 'next/link';
import { BackLink } from '../../back-link';
import { getCategories, getSettings } from '@/lib/config';
import { getCustomerCategories } from '@/lib/passes';
import { Refused } from '../../report-frame';
import { NewPassForm } from './new-pass-form';

export const metadata = { title: 'New pass · QR Parking Admin' };

/** PASS-1: create a pass (unpaid, no QR until its payment is confirmed). Written new. */
export default async function NewPassPage() {
  const [vehicles, customers, settings] = await Promise.all([getCategories(), getCustomerCategories(), getSettings()]);
  if (!vehicles.ok) return <Refused message={vehicles.message} />;
  if (!customers.ok) return <Refused message={customers.message} />;
  if (!settings.ok) return <Refused message={settings.message} />;

  return (
    <>
      <BackLink fallback="/passes" />
      <p className="mb-1 text-sm"><Link href="/passes" className="text-ink-soft underline">Passes</Link></p>
      <h1 className="font-display text-[21px] font-bold text-ink">New pass</h1>
      <p className="mb-5 mt-1 max-w-2xl text-[12.5px] text-ink-soft">
        The pass is saved unpaid, with no QR. Its dates are set when its payment is confirmed, from that day (Lagos). One pass per
        plate: a plate that already has a pass (active, unpaid or expired) is renewed on its own page, never created again.
      </p>
      <NewPassForm
        vehicles={vehicles.data.filter((v) => v.isActive).map((v) => ({ id: v.id, name: v.name }))}
        customers={customers.data.filter((c) => c.isActive)}
        minAmountKobo={settings.data.passMinAmountKobo}
      />
    </>
  );
}
