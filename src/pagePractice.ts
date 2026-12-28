import type { ImageOcclusionMeta, Region } from './types.js';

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

// Crop coordinates are PDF points. Mask coordinates are pixels inside that crop.
export function pageMaskBoxes([x, y, w, h]: Region, io?: ImageOcclusionMeta | null) {
  if (!io?.masks.length || !(io.size[0] > 0 && io.size[1] > 0)) {
    return [{ id: 'crop', x, y, w, h }];
  }
  return io.masks.map(({ id, rect }) => ({
    id,
    x: x + w * rect[0] / io.size[0],
    y: y + h * rect[1] / io.size[1],
    w: w * rect[2] / io.size[0],
    h: h * rect[3] / io.size[1],
  }));
}
