import { backendUrl } from '@/lib/backend-url.mjs';
import { readSession } from '@/lib/session';
import { terminalModeResponse } from '@/lib/terminal-mode-route';
import { mayUsePortal } from '@/lib/users-types';

/** TERM-1: test or live, for the LIVE bar of an open page. READ-ONLY and GET only; the guards are in lib/terminal-mode-route.ts. */
export const dynamic = 'force-dynamic';

export async function GET() {
  const { accessToken, user } = await readSession();
  return terminalModeResponse(mayUsePortal(user?.role) ? accessToken : undefined, fetch, backendUrl());
}
