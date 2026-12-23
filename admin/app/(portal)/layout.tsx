import { redirect } from 'next/navigation';
import { signOut } from '@/lib/auth-actions';
import { getSettings } from '@/lib/config';
import { readSession } from '@/lib/session';
import { liveState } from '@/lib/terminal-types';
import { mayUsePortal } from '@/lib/users-types';
import { LiveBar } from './live-bar';
import { Shell, type NavItem } from './shell';

/**
 * The signed-in shell. Adapted from eparking admin/app/(portal)/layout.tsx
 * (359c0c1): ADMIN only, qrpark's sections; the site name comes from the
 * sign-in answer, not an environment variable.
 *
 * Not the security boundary: the backend checks the token and the ADMIN role
 * on every route these screens call. Sign-out is a Server Action (POST).
 */
/** Every signed-in page is rendered per request from the backend; nothing is prerendered or cached. */
export const dynamic = 'force-dynamic';

export default async function PortalLayout({ children }: { children: React.ReactNode }) {
  const { user, refreshToken } = await readSession();
  if (!refreshToken) redirect('/login');
  if (user && !mayUsePortal(user.role)) redirect('/login');

  // TERM-1: the red LIVE bar, on every page while the card terminals take real money.
  const settings = await getSettings();

  const nav: NavItem[] = [
    { href: '/', label: 'Dashboard', icon: 'overview', group: 'Reports' },
    { href: '/transactions', label: 'Transactions', icon: 'passes', group: 'Reports' },
    { href: '/incomplete', label: 'Incomplete sessions', icon: 'info', group: 'Reports' },
    { href: '/finance', label: 'Finance', icon: 'finance', group: 'Reports' },
    { href: '/tout', label: 'Cash (Tout)', icon: 'finance', group: 'Reports' },
    { href: '/attention', label: 'Transfers needing attention', icon: 'info', group: 'Reports' },
    { href: '/audit', label: 'Audit log', icon: 'audit', group: 'Reports' },
    { href: '/passes', label: 'Passes', icon: 'passes', group: 'Passes' },
    { href: '/pass-visits', label: 'Pass visits', icon: 'overview', group: 'Passes' },
    { href: '/settings', label: 'Configuration', icon: 'settings', group: 'Configure' },
    { href: '/operators', label: 'Operators', icon: 'staff', group: 'Configure' },
  ];

  return (
    <Shell
      nav={nav}
      user={user ? { name: user.name, username: user.username, role: user.role } : null}
      liveBar={<LiveBar initial={liveState(settings.ok ? settings.data.terminalMode : undefined)} />}
      siteName={user?.siteName ?? 'QR Parking'}
      signOut={
        <form action={signOut}>
          <button
            type="submit"
            className="rounded-lg border border-line px-3 py-1.5 text-xs font-medium text-ink-soft hover:bg-line-soft hover:text-ink"
          >
            Sign out
          </button>
        </form>
      }
    >
      {children}
    </Shell>
  );
}
