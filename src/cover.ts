import type { CoveredSentence } from './types.js';

const EDGE = /[\s，。、；：！？,.;:!?"“”'‘’()（）]/;

/** Turns a rough swipe into a clean cover: no stray spaces or punctuation at either end. */
export function coverFromSelection(text: string, start: number, end: number): CoveredSentence | null {
  let s = Math.min(start, end);
  let e = Math.max(start, end);
  while (s < e && EDGE.test(text[s])) s++;
  while (e > s && EDGE.test(text[e - 1])) e--;
  if (s === e) return null;
  return { before: text.slice(0, s), target: text.slice(s, e), after: text.slice(e) };
}

/** Something must stay in sight, or there is nothing to recall from. */
export function hasClue({ before, after }: CoveredSentence): boolean {
  return [...before, ...after].some((ch) => !EDGE.test(ch));
}
