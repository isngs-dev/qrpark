import { getGates, getSettings } from '@/lib/config';
import { TerminalForm } from './terminal-form';

export const metadata = { title: 'Card terminal · QR Parking Admin' };

/** TERM-1: the switch for "Card on terminal" and what it needs. Off until an admin switches it on. */
export default async function TerminalSettings() {
  const [settings, gates] = await Promise.all([getSettings(), getGates()]);
  if (!settings.ok) return <p className="rounded-md bg-bad-wash px-3 py-2 text-sm text-bad">{settings.message}</p>;
  if (!gates.ok) return <p className="rounded-md bg-bad-wash px-3 py-2 text-sm text-bad">{gates.message}</p>;
  return <TerminalForm settings={settings.data} gates={gates.data} />;
}
