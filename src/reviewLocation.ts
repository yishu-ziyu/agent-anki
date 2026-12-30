import { findQuote, spanBoxes, type Box, type PageText } from './lectureText.js';
import { pageMaskBoxes } from './pagePractice.js';
import type { CardMeta } from './types.js';

export function reviewLocation(meta: CardMeta, text?: PageText): Box[] {
  if (meta.region && meta.io) return pageMaskBoxes(meta.region, meta.io);
  if (!text || !meta.quote || !meta.blank) return [];
  const sentence = findQuote(text.glyphs, meta.quote);
  if (!sentence) return [];
  // Old cards have no absolute character offset. Never guess between repeated sentences.
  const other = findQuote(text.glyphs, meta.quote, { from: sentence.to, to: text.glyphs.length });
  if (other) return [];
  // Card creation counts literal occurrences. Do not collapse A-B and AB or guess a missing occurrence.
  const nth = meta.nth ?? 0;
  const pieces = meta.quote.split(meta.blank);
  if (!Number.isInteger(nth) || nth < 0 || nth >= pieces.length - 1) return [];
  const start = pieces.slice(0, nth + 1).join(meta.blank).length;
  const glyphs = text.glyphs.slice(sentence.from, sentence.to);
  const raw = glyphs.map(g => g.c).join('');
  if (raw !== meta.quote) {
    // Line breaks may add spaces or remove a hyphen. Only a single unambiguous match is safe.
    const compact = (s: string) => s.normalize('NFKC').replace(/[\s−-]+/g, '');
    const key = compact(meta.blank);
    if (!key || compact(raw).split(key).length !== 2 || compact(meta.quote).split(key).length !== 2) return [];
    const span = findQuote(text.glyphs, meta.blank, sentence);
    return span ? spanBoxes(text.glyphs, span) : [];
  }
  const from = sentence.from + Array.from(raw.slice(0, start)).length;
  return spanBoxes(text.glyphs, {from, to: from + Array.from(meta.blank).length});
}
