import Link from 'next/link';
import { BackLink } from '../../../back-link';
import { getPass } from '@/lib/passes';
import { Refused } from '../../../report-frame';
import { StickerPrinter } from './sticker-printer';

export const metadata = { title: 'Print sticker · QR Parking Admin' };

/**
 * PASS-1: the sticker print page. Written new. The address carries only the
 * pass id; the QR token is fetched by the Print button (a Server Action, POST)
 * and held only in the printer component's state (sticker-printer.tsx).
 */
export default async function StickerPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const result = await getPass(id);
  if (!result.ok) return <Refused message={result.message} />;
  const p = result.data;

  return (
    <>
      <BackLink fallback={`/passes/${p.id}`} />
      <p className="mb-1 text-sm print:hidden">
        <Link href="/passes" className="text-ink-soft underline">Passes</Link>
        <span className="text-ink-soft"> / </span>
        <Link href={`/passes/${p.id}`} className="text-ink-soft underline">{p.holderName}</Link>
      </p>
      <h1 className="font-display text-[21px] font-bold text-ink print:hidden">Print sticker</h1>
      {p.state === 'CANCELLED' || p.sticker === null ? (
        <p className="mt-4 rounded-md bg-bad-wash px-4 py-3 text-sm text-bad">
          {p.state === 'CANCELLED' ? 'This pass is cancelled: no sticker.' : 'No sticker until the first payment is confirmed.'}
        </p>
      ) : (
        <StickerPrinter passId={p.id} holderName={p.holderName} plate={p.plate} printCount={p.sticker.printCount} />
      )}
    </>
  );
}
