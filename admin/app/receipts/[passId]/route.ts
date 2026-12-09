import type { NextRequest } from 'next/server';
import { backendUrl } from '@/lib/backend-url.mjs';
import { receiptResponse } from '@/lib/receipt-route';
import { readSession } from '@/lib/session';
import { mayUsePortal } from '@/lib/users-types';

/**
 * PASS-1: a pass's receipt image, as a download. READ-ONLY and GET only; the
 * guards are in lib/receipt-route.ts (tested there). The backend audits every
 * view. The middleware has already refreshed the session cookies.
 */
export const dynamic = 'force-dynamic';

export async function GET(_request: NextRequest, context: { params: Promise<{ passId: string }> }) {
  const { passId } = await context.params;
  const { accessToken, user } = await readSession();
  const admin = accessToken && mayUsePortal(user?.role) ? accessToken : undefined;
  return receiptResponse(passId, admin, fetch, backendUrl());
}
