import type { Train } from '@tt/shared';

const clockFmt = new Intl.DateTimeFormat('en-IE', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Dublin' });

/** "09:43" in Irish time. */
export const clock = (iso: string | null | undefined) => (iso ? clockFmt.format(new Date(iso)) : '—');

/** 75_000 → "1m 15s"; 3_900_000 → "1h 05m". */
export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

export function lateClass(mins: number | null): string {
  if (mins == null) return '';
  return mins <= 1 ? 'ok' : mins <= 5 ? 'warn' : 'bad';
}

export const SERVICE_LABEL: Record<Train['service'], string> = {
  dart: 'DART',
  commuter: 'Commuter',
  intercity: 'Intercity',
  other: 'Train',
};

export const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** "Dublin Connolly" → "Connolly" for compact display. */
export const shortName = (s: string) => s.replace(/^Dublin\s+/, '');
