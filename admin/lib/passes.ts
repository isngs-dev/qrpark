import { api } from './api';
import type { CustomerCategory, PassFilter, PassRow, PassView } from './passes-types';
import { isId } from './passes-types';

/**
 * PASS-1: reading passes and customer categories. Server-only (the session
 * cookies). Written new. Nothing here ever reads a QR token: the pass views
 * carry none.
 */

export const getCustomerCategories = () => api<CustomerCategory[]>('/admin/customer-categories');

export function getPasses(state: PassFilter, q: string) {
  const query = new URLSearchParams({ state });
  if (q.trim()) query.set('q', q.trim());
  return api<PassRow[]>(`/admin/passes?${query.toString()}`);
}

export async function getPass(id: string) {
  if (!isId(id)) return { ok: false as const, status: 404, message: 'Unknown pass' };
  return api<PassView>(`/admin/passes/${id}`);
}
