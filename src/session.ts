const KEY = 'aa:sessionSize';
const MINUTES_PER_CARD = 0.4;

export const SESSION_SIZES = [10, 20, 40] as const;
/** null means every due card. */
export type SessionSize = number | null;

export function loadSessionSize(): SessionSize {
  const raw = localStorage.getItem(KEY);
  if (raw === 'all') return null;
  const n = Number(raw);
  return (SESSION_SIZES as readonly number[]).includes(n) ? n : 20;
}

export function saveSessionSize(size: SessionSize): void {
  localStorage.setItem(KEY, size === null ? 'all' : String(size));
}

export function sessionCount(size: SessionSize, due: number): number {
  return size === null ? due : Math.min(size, due);
}

export function estimateMinutes(count: number): number {
  return Math.max(1, Math.round(count * MINUTES_PER_CARD));
}
