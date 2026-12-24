import { CJK, roughWidth, type TextRun } from './lectureText.js';

/** A word, or a stretch of Chinese, as the recogniser found it. `base` is where the letters stand. */
export interface OcrPiece {
  str: string;
  x: number;
  width: number;
  base: number;
}

/** One recognised line, in picture pixels with y growing downwards. */
export interface OcrLine {
  size: number;
  pieces: OcrPiece[];
}

interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** The parts of a tesseract result that are used here. */
export interface TesseractBlock {
  paragraphs: {
    lines: {
      confidence: number;
      bbox: Rect;
      words: { text: string; confidence: number; bbox: Rect; symbols: { text: string; bbox: Rect }[] }[];
    }[];
  }[];
}

/** One line from Apple's recogniser: its text and four corners. */
export interface VisionLine {
  text: string;
  topLeft: [number, number];
  topRight: [number, number];
  bottomLeft: [number, number];
}

const LETTER = /[\p{L}\p{N}]/u;
const MIN_CONFIDENCE = 35;
/** What a coloured square or dot in front of a line gets read as. */
const FALSE_MARK = /^[”“"'‘’。=*».,，、~_|■>\-—一]{1,2}$/;

const median = (all: number[]) => [...all].sort((a, b) => a - b)[all.length >> 1] ?? 0;

const slopeOf = (points: [number, number][]) => {
  const mx = points.reduce((s, p) => s + p[0], 0) / points.length;
  const my = points.reduce((s, p) => s + p[1], 0) / points.length;
  const over = points.reduce((s, p) => s + (p[0] - mx) ** 2, 0);
  return over ? points.reduce((s, p) => s + (p[0] - mx) * (p[1] - my), 0) / over : 0;
};

/** Chinese letters stand one letter-size apart, which is steadier than how tall each was found to be. */
function sizeOf(symbols: { text: string; bbox: Rect }[], width: number) {
  const steps = symbols.flatMap((s, i) => {
    const next = symbols[i + 1];
    return next && CJK.test(s.text) && CJK.test(next.text) && next.bbox.x0 > s.bbox.x0 ? [next.bbox.x0 - s.bbox.x0] : [];
  });
  if (steps.length > 2) return median(steps);
  const letters = symbols.filter((s) => LETTER.test(s.text));
  if (symbols.length > 24) return width / symbols.reduce((s, c) => s + roughWidth(c.text), 0) / 1.1;
  const heights = letters.map((s) => s.bbox.y1 - s.bbox.y0).sort((a, b) => a - b);
  return heights[Math.floor(heights.length * 0.8)] / (letters.some((s) => CJK.test(s.text)) ? 0.92 : 0.72);
}

export function fromTesseract(blocks: TesseractBlock[]): OcrLine[] {
  const rows = blocks
    .flatMap((b) => b.paragraphs.flatMap((p) => p.lines))
    .filter((l) => l.confidence >= MIN_CONFIDENCE && l.words.some((w) => LETTER.test(w.text)))
    .map(({ words }) => {
      const [first, second] = words;
      const size = sizeOf(words.flatMap((w) => w.symbols), words[words.length - 1].bbox.x1 - first.bbox.x0);
      const apart = !!second && (/^[”。=»]/.test(first.text) || second.bbox.x0 - first.bbox.x1 > size * 0.35);
      const marked = apart && FALSE_MARK.test(first.text);
      const solid = words.flatMap((w) => w.symbols).filter((s) => LETTER.test(s.text));
      const chinese = solid.filter((s) => CJK.test(s.text));
      const isChinese = chinese.length * 2 > solid.length;
      const feet = (isChinese ? chinese : solid).map((s): [number, number] => [(s.bbox.x0 + s.bbox.x1) / 2, s.bbox.y1]);
      return { words: marked ? [{ ...first, text: '•' }, ...words.slice(1)] : words, size, feet, isChinese };
    });
  const slope = median(rows.filter((r) => r.feet.length > 9).map((r) => slopeOf(r.feet)));

  return rows.map(({ words, size, feet, isChinese }) => {
    const foot = median(feet.map(([x, y]) => y - slope * x)) - (isChinese ? size * 0.08 : 0);
    return {
      size,
      pieces: words.map((w) => ({
        str: w.text,
        x: w.bbox.x0,
        width: w.bbox.x1 - w.bbox.x0,
        base: foot + slope * w.bbox.x0,
      })),
    };
  });
}

interface Placed {
  line: OcrLine;
  x0: number;
  x1: number;
  y0: number;
  y1: number;
}

/** Apple gives lines top to bottom, so two columns come mixed. Split at the widest gaps, columns before rows. */
function inReadingOrder(all: Placed[]): Placed[] {
  if (all.length < 2) return all;
  const cut = (from: 'x0' | 'y0', to: 'x1' | 'y1', least: number) => {
    const sorted = [...all].sort((a, b) => a[from] - b[from]);
    let end = sorted[0][to];
    let widest = least;
    let at = 0;
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i][from] - end > widest) {
        widest = sorted[i][from] - end;
        at = i;
      }
      end = Math.max(end, sorted[i][to]);
    }
    return at ? [sorted.slice(0, at), sorted.slice(at)] : null;
  };
  const size = median(all.map((p) => p.line.size));
  const parts = cut('x0', 'x1', size) ?? cut('y0', 'y1', 0);
  if (parts) return parts.flatMap(inReadingOrder);
  return [...all].sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
}

export function fromVision(found: VisionLine[], widthOf: (c: string) => number): OcrLine[] {
  const tilt = median(found.filter((l) => l.text.length > 9).map((l) => (l.topRight[1] - l.topLeft[1]) / (l.topRight[0] - l.topLeft[0] || 1)));
  const placed = found.map(({ text, topLeft, topRight, bottomLeft }): Placed => {
    const height = Math.hypot(bottomLeft[0] - topLeft[0], bottomLeft[1] - topLeft[1]);
    const along = [topRight[0] - topLeft[0], topRight[1] - topLeft[1]];
    const size = height / 1.12;
    const total = Array.from(text).reduce((s, c) => s + widthOf(c), 0) || 1;
    const pieces: OcrPiece[] = [];
    let at = 0;
    for (const [str] of text.matchAll(/\s+|[^\s\u3000-\u30ff\u3400-\u9fff\uff00-\uffef]+|[\u3000-\u30ff\u3400-\u9fff\uff00-\uffef]{1,8}/g)) {
      const share = Array.from(str).reduce((s, c) => s + widthOf(c), 0) / total;
      if (str.trim())
        pieces.push({
          str,
          x: topLeft[0] + along[0] * at,
          width: along[0] * share,
          base: topLeft[1] + along[1] * at + size * 0.88,
        });
      at += share;
    }
    return {
      line: { size, pieces },
      x0: topLeft[0] + tilt * topLeft[1],
      x1: topRight[0] + tilt * topRight[1],
      y0: topLeft[1] - tilt * topLeft[0] + height * 0.2,
      y1: topLeft[1] - tilt * topLeft[0] + height * 0.8,
    };
  });
  return inReadingOrder(placed).map((p) => p.line);
}

/** Lines in one font come out a little different in height; give those one size so paragraphs hold together. */
function evenSizes(lines: OcrLine[]) {
  const sorted = [...lines].sort((a, b) => a.size - b.size);
  const even = new Map<OcrLine, number>();
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    while (j < sorted.length && sorted[j].size <= sorted[i].size * 1.18) j++;
    const size = median(sorted.slice(i, j).map((l) => l.size));
    for (; i < j; i++) even.set(sorted[i], size);
  }
  return even;
}

const tidy = (n: number) => Math.round(n * 100) / 100;

/** Turn recognised lines into the same text runs a PDF gives. `scale` is pixels per page point. */
export function toRuns(lines: OcrLine[], scale: number): TextRun[] {
  const sizes = evenSizes(lines);
  return lines.flatMap((line, n) => {
    const size = sizes.get(line)!;
    return line.pieces.flatMap((p, i): TextRun[] => {
      const next = line.pieces[i + 1];
      const glued = next && CJK.test(p.str.slice(-1)) && CJK.test(next.str[0]) && next.x - p.x - p.width < size * 1.2;
      const run = (str: string, x: number, width: number): TextRun => ({
        str,
        width: tidy(width / scale),
        transform: [size / scale, 0, 0, -size / scale, x / scale, p.base / scale].map(tidy),
        line: n,
      });
      const own = run(p.str, p.x, glued ? next.x - p.x : p.width);
      return next && !glued ? [own, run(' ', p.x + p.width, 0)] : [own];
    });
  });
}
