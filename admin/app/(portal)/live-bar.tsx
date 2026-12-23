'use client';

import { usePathname } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { keepLive, liveState, type LiveState } from '@/lib/terminal-types';

/**
 * TERM-1: the LIVE marker, on every signed-in page while the server's card
 * terminal mode is live (whether or not the switch is on). Written new.
 *
 * The layout reads the mode for the first page, but Next keeps a layout while
 * the admin moves about; so it is asked again on every page change and when
 * the tab is looked at again. With no answer a LIVE bar stays, and a page that
 * cannot tell says so. Never printed.
 */
export function LiveBar({ initial }: { initial: LiveState }) {
  const [state, setState] = useState(initial);
  const pathname = usePathname();
  const first = useRef(true);

  useEffect(() => setState((shown) => keepLive(shown, initial)), [initial]);

  useEffect(() => {
    let gone = false;
    const check = async () => {
      const answered = await fetch('/terminal-mode', { cache: 'no-store' })
        .then((r) => r.json() as Promise<{ mode?: unknown }>)
        .then((b) => liveState(b.mode))
        .catch(() => 'unknown' as const);
      if (!gone) setState((shown) => keepLive(shown, answered));
    };
    // The layout has just answered for the first page.
    if (first.current) first.current = false;
    else void check();
    const seen = () => {
      if (document.visibilityState === 'visible') void check();
    };
    document.addEventListener('visibilitychange', seen);
    return () => {
      gone = true;
      document.removeEventListener('visibilitychange', seen);
    };
  }, [pathname]);

  if (state === 'test') return null;
  const live = state === 'live';
  return (
    <div
      role="status"
      data-testid="live-bar"
      className={`sticky top-[var(--header-h)] z-[15] px-5 py-1.5 text-center text-[12.5px] print:hidden ${live ? 'bg-bad text-paper' : 'bg-pending-wash text-pending'}`}
    >
      {live ? (
        <>
          <strong className="font-bold tracking-[0.04em]">LIVE CARD PAYMENTS</strong>
          <span className="ml-2">The booth card terminals take real money.</span>
        </>
      ) : (
        'Could not check whether the card terminals are LIVE. Treat them as live until this message is gone.'
      )}
    </div>
  );
}
