'use client';

import { useRouter } from 'next/navigation';

/**
 * PASS-2c: "Back" on detail pages. Goes back in this tab's history when there
 * is one (keeping the list's filter and page), else to the given page.
 */
export function BackLink({ fallback, label = 'Back' }: { fallback: string; label?: string }) {
  const router = useRouter();
  return (
    <button
      type="button"
      data-testid="back"
      onClick={() => (window.history.length > 1 ? router.back() : router.push(fallback))}
      className="mb-2 inline-flex items-center gap-1 rounded-md border border-line px-2.5 py-1 text-sm text-ink-soft hover:text-ink print:hidden"
    >
      <span aria-hidden="true">←</span> {label}
    </button>
  );
}
