import { liveState } from './terminal-types.ts';

/**
 * TERM-1: is the card terminal LIVE? For the bar on a page that is already
 * open (app/terminal-mode/route.ts, GET only). A plain function so it can be
 * tested without a server. It answers one word and nothing else of the
 * settings; without a clear answer the word is "unknown".
 */
export async function terminalModeResponse(accessCookie: string | undefined, fetchFn: typeof fetch, backend: string): Promise<Response> {
  const answer = (status: number, mode: string) =>
    new Response(JSON.stringify({ mode }), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
  if (!accessCookie) return answer(401, 'unknown');
  try {
    const response = await fetchFn(`${backend}/admin/settings`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessCookie}`, Accept: 'application/json' },
      cache: 'no-store',
    });
    const body = response.ok ? ((await response.json()) as { terminalMode?: unknown } | null) : null;
    return answer(200, liveState(body?.terminalMode));
  } catch {
    return answer(200, 'unknown');
  }
}
