import type { DeckSummary } from './types.js';

export interface DeckLabel {
  group: string | null;
  name: string;
}

/** "Anki · AI产品经理 / AI基础" → group "AI产品经理", name "AI基础". */
export function deckLabel(deckName: string): DeckLabel {
  const plain = deckName.replace(/^Anki\s*·\s*/, '').trim();
  const parts = plain.split(' / ').map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2) return { group: null, name: plain || deckName };
  return { group: parts.slice(0, -1).join(' / '), name: parts[parts.length - 1] };
}

export interface DeckGroup {
  group: string | null;
  decks: { deck: DeckSummary; name: string }[];
}

/** Ungrouped decks first, then folders in their original order. */
export function groupDecks(decks: DeckSummary[]): DeckGroup[] {
  const groups = new Map<string | null, DeckGroup>([[null, { group: null, decks: [] }]]);
  for (const deck of decks) {
    const { group, name } = deckLabel(deck.deckName);
    if (!groups.has(group)) groups.set(group, { group, decks: [] });
    groups.get(group)!.decks.push({ deck, name });
  }
  return [...groups.values()].filter((g) => g.decks.length > 0);
}
