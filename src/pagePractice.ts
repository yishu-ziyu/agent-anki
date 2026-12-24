// A page drill is a rehearsal. Only the scheduled review screen writes grades.
export interface PageRound<T> {
  cards: readonly T[];
  index: number;
  revealed: boolean;
  missed: T[];
}

export function startRound<T>(cards: readonly T[]): PageRound<T> {
  return { cards, index: 0, revealed: false, missed: [] };
}

export function advance<T>(round: PageRound<T>, action: 'show' | 'miss' | 'know' | 'retry'): PageRound<T> {
  const { cards, index, revealed, missed } = round;
  if (index >= cards.length) return action === 'retry' && missed.length ? startRound(missed) : round;
  if (action === 'show') return { ...round, revealed: true };
  if (!revealed || action === 'retry') return round;
  return { cards, index: index + 1, revealed: false, missed: action === 'miss' ? [...missed, cards[index]] : missed };
}
