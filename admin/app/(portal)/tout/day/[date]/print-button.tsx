'use client';

/** TOUT-3: prints the day sheet (the browser's own print; the sheet is drawn only on paper). */
export function PrintButton() {
  return (
    <button
      type="button"
      onClick={() => window.print()}
      className="rounded-md border border-line bg-surface px-3 py-1.5 text-sm font-medium text-ink hover:bg-paper print:hidden"
    >
      Print day sheet
    </button>
  );
}
