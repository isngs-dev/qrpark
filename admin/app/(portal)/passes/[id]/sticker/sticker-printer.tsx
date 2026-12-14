'use client';

import { useEffect, useState, useTransition } from 'react';
import { printSticker } from '@/lib/passes-actions';
import { qrDrawing } from '@/lib/qr';
import { stickerNameLine, stickerVehicleLine } from '@/lib/sticker-layout';
import type { Sticker } from '@/lib/passes-types';
import { dayLabel } from '@/lib/reports-types';

/**
 * PASS-1: prints a pass sticker. Written new.
 *
 * "Get sticker" asks the backend for this print (counted and audited there,
 * never the token). The QR is drawn HERE, in the page, by the bundled
 * qrcode-generator (lib/qr.ts): no outside QR service, no image request, the
 * token is never in a URL. It is held in this component's state only, and
 * dropped as soon as the print dialog closes (afterprint), on Close, or when
 * the page is left.
 *
 * The sticker carries the GSD and AIC logos, the brand line, a large QR, the
 * holder's name and, on one line beneath it, the vehicle type and the plate
 * (PASS-2c, lib/sticker-layout.ts: shrunk to fit, the plate never cut). No
 * valid-until date: a renewal keeps the same QR, so a printed date would go
 * stale.
 */
export function StickerPrinter({ passId, holderName, plate, printCount }: { passId: string; holderName: string; plate: string; printCount: number }) {
  const [sticker, setSticker] = useState<Sticker | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [printed, setPrinted] = useState<number | null>(null);
  const [pending, start] = useTransition();

  // Drop the token once the print dialog closes, whatever was chosen in it.
  useEffect(() => {
    if (!sticker) return;
    const drop = () => {
      setPrinted(sticker.printCount);
      setSticker(null);
    };
    window.addEventListener('afterprint', drop);
    return () => window.removeEventListener('afterprint', drop);
  }, [sticker]);

  function get() {
    setError(null);
    setPrinted(null);
    start(async () => {
      const answer = await printSticker(passId);
      if (answer.ok) setSticker(answer.sticker);
      else setError(answer.error);
    });
  }

  if (!sticker) {
    return (
      <div className="mt-4 max-w-xl space-y-3">
        <p className="text-sm text-ink-soft">
          {holderName} · <span className="font-mono">{plate}</span> · QR issued for printing {printCount} time{printCount === 1 ? '' : 's'} so far.
          Each &ldquo;Get sticker&rdquo; counts as one issue, in the audit log (the page cannot tell whether it was printed). The QR is the same every time.
        </p>
        {printed !== null ? (
          <p role="status" className="rounded-md bg-good-wash px-3 py-2 text-sm text-good">
            Issue {printed}: the print dialog closed. The QR is no longer held by this page.
          </p>
        ) : null}
        {error ? <p role="alert" className="rounded-md bg-bad-wash px-3 py-2 text-sm text-bad">{error}</p> : null}
        <button type="button" onClick={get} disabled={pending} className="rounded-md bg-ink px-3.5 py-2 text-sm font-medium text-paper disabled:opacity-60">
          {pending ? 'Getting…' : printed !== null ? 'Get sticker again (reprint)' : 'Get sticker'}
        </button>
      </div>
    );
  }

  return (
    <div className="mt-4 space-y-4">
      <div className="flex flex-wrap items-center gap-3 print:hidden">
        <button type="button" onClick={() => window.print()} className="rounded-md bg-ink px-3.5 py-2 text-sm font-medium text-paper">
          Print
        </button>
        <button
          type="button"
          onClick={() => {
            setSticker(null);
          }}
          className="rounded-md border border-line px-3.5 py-2 text-sm text-ink"
        >
          Close without printing
        </button>
        <span className="text-xs text-ink-soft">
          Print {sticker.printCount}. {sticker.customerCategory}, {sticker.vehicleCategory}
          {sticker.validUntil ? `, valid until ${dayLabel(sticker.validUntil)}` : ''} (not printed: a renewal keeps this QR).
        </span>
      </div>
      <StickerFace sticker={sticker} />
    </div>
  );
}

/** The sticker itself: black on white whatever the portal's theme, and the only thing on the printed page. */
export function StickerFace({ sticker }: { sticker: Sticker }) {
  const qr = qrDrawing(sticker.token);
  const name = stickerNameLine(sticker.holderName);
  const vehicle = stickerVehicleLine(sticker.vehicleCategory, sticker.plate);
  return (
    <div className="sticker-print mx-auto w-[96mm] rounded-[3mm] border border-[#000] bg-[#fff] p-[5mm] text-[#000]">
      <div className="flex items-center justify-between gap-[3mm]">
        <img src="/gsd-logo.png" alt="GSD" className="h-[14mm] w-[14mm] object-contain" />
        <div className="text-center leading-tight">
          <p className="text-[4.2mm] font-bold">{sticker.brandLine}</p>
          {sticker.contactLine ? <p className="mt-[1mm] text-[2.8mm]">{sticker.contactLine}</p> : null}
        </div>
        <img src="/aic-logo.png" alt="AIC" className="h-[14mm] w-[14mm] object-contain" />
      </div>
      <p className="mt-[3mm] text-center text-[3.4mm] font-semibold tracking-[0.3em]">PARKING PASS</p>
      <svg
        viewBox={`0 0 ${qr.size} ${qr.size}`}
        role="img"
        aria-label="Pass QR code"
        shapeRendering="crispEdges"
        className="mx-auto mt-[2mm] block h-[70mm] w-[70mm]"
      >
        <rect width={qr.size} height={qr.size} fill="#fff" />
        <path d={qr.path} fill="#000" />
      </svg>
      <p
        data-testid="sticker-name"
        className={`mt-[2mm] text-center font-bold leading-tight ${name.wraps ? 'break-words' : 'whitespace-nowrap'}`}
        style={{ fontSize: `${name.sizeMm}mm` }}
      >
        {name.text}
      </p>
      <p
        data-testid="sticker-vehicle-line"
        className="mt-[1mm] whitespace-nowrap text-center font-mono font-bold tracking-wider"
        style={{ fontSize: `${vehicle.sizeMm}mm` }}
      >
        {vehicle.text}
      </p>
    </div>
  );
}
