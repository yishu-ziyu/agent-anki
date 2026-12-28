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
  const blank = findQuote(text.glyphs, meta.blank, sentence, meta.nth);
  return blank ? spanBoxes(text.glyphs, blank) : [];
}
