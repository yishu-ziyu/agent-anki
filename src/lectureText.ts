/** A stretch of text placed on the page; `transform` is already in page points with y growing downwards. */
export interface TextRun {
  str: string;
  transform: number[];
  width: number;
  /** Set when the source already knows its lines, which on a tilted photo do not stay level. */
  line?: number;
}

/** One visible character. Coordinates are page points, y grows downwards, `y` is the top edge. */
export interface Glyph {
  c: string;
  x: number;
  y: number;
  w: number;
  h: number;
  line: number;
}

/** A sentence, as a half-open range of glyphs. */
export interface Span {
  from: number;
  to: number;
}

export interface PageText {
  glyphs: Glyph[];
  spans: Span[];
}

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Line {
  from: number;
  to: number;
  x0: number;
  x1: number;
  base: number;
  size: number;
}

export const CJK = /[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/;
const WORD = /[\p{L}\p{N}]/u;
const ENDS = /[。！？!?]/;
const CLOSERS = /[”’」』）)\]】》"']/;
const BULLET = /^[\s]*(?:[•●○◦▪■□◆◇►▶➢➤✓✔‣⁃·*\uf000-\uf0ff]|[-–—](?=\s)|[(（]?(?:\d{1,2}|[a-zA-Z]|[一二三四五六七八九十]{1,3})[)）、]|\d{1,2}[.．](?!\d)|[①-⑳])/;
const ABBREVIATION = /(?:^|[\s(（])(?:e\.g|i\.e|etc|vs|cf|al|ex|fig|eq|no|pp?|dr|mr|mrs|prof|st|ch|sec|[a-z])$/i;

const isBlank = (c: string) => !c.trim();

export const roughWidth = (c: string) => (CJK.test(c) ? 1 : /[ilj.,;:'| ]/.test(c) ? 0.28 : /[mwMW]/.test(c) ? 0.85 : 0.53);

const widths = new Map<string, number>();
let ruler: CanvasRenderingContext2D | null = null;

/** How wide a character is next to the others, from the browser's own serif font. */
export function glyphWidth(c: string) {
  let w = widths.get(c);
  if (w === undefined) {
    ruler ??= document.createElement('canvas').getContext('2d');
    if (!ruler) return 1;
    ruler.font = '100px serif';
    w = ruler.measureText(c).width / 100;
    widths.set(c, w);
  }
  return w;
}

function toLines(runs: TextRun[], widthOf: (c: string) => number) {
  const glyphs: Glyph[] = [];
  const lines: Line[] = [];
  let line: Line | null = null;
  let lineOf: number | undefined;
  let pendingSpace = false;

  for (const run of runs) {
    const [a, b, , d, e, f] = run.transform;
    if (!run.str) continue;
    if (Math.abs(b) > Math.abs(a) * 0.2) continue;
    if (isBlank(run.str)) {
      pendingSpace = true;
      continue;
    }
    const size = Math.abs(d) || Math.abs(a);
    const base = f;
    const chars = Array.from(run.str);
    const weights = chars.map(widthOf);
    const total = weights.reduce((s, w) => s + w, 0) || 1;

    const near: Line | null = line;
    const gap = near ? e - near.x1 : 0;
    const big = near ? Math.max(near.size, size) : size;
    const level = run.line === undefined ? !!near && Math.abs(base - near.base) < big * 0.55 : run.line === lineOf;
    const same = near !== null && level && gap > -big * 0.6 && gap < big * 1.5;
    lineOf = run.line;
    if (!same || !near) {
      line = { from: glyphs.length, to: glyphs.length, x0: e, x1: e, base, size };
      lines.push(line);
      pendingSpace = false;
    } else if (size > near.size * 1.05) {
      near.size = size;
      near.base = base;
    }
    const row = line!;
    if (pendingSpace || (same && gap > size * 0.22)) {
      const prev = glyphs[glyphs.length - 1];
      if (prev && !isBlank(prev.c) && row.to > row.from)
        glyphs.push({ c: ' ', x: row.x1, y: prev.y, w: Math.max(0, e - row.x1), h: prev.h, line: lines.length - 1 });
    }
    pendingSpace = false;
    let x = e;
    chars.forEach((c, i) => {
      const w = (run.width * weights[i]) / total;
      glyphs.push({ c, x, y: base - size * 0.88, w, h: size * 1.12, line: lines.length - 1 });
      x += w;
    });
    row.to = glyphs.length;
    row.x1 = Math.max(row.x1, e + run.width);
  }
  for (const l of lines) settleLine(glyphs, l);
  return { glyphs, lines };
}

/** Measure a line by its words, so a big bullet or a small footnote mark does not count. */
function settleLine(glyphs: Glyph[], line: Line) {
  const mark = BULLET.exec(textOf(glyphs, line.from, line.to));
  const body = glyphs.slice(line.from + (mark ? Array.from(mark[0]).length : 0), line.to).filter((g) => !isBlank(g.c));
  if (!body.length) return;
  const byHeight = new Map<number, number>();
  for (const g of body) byHeight.set(g.h, (byHeight.get(g.h) ?? 0) + 1);
  const [h] = [...byHeight].reduce((a, b) => (b[1] > a[1] ? b : a));
  const usual = body.find((g) => g.h === h)!;
  line.size = h / 1.12;
  line.base = usual.y + line.size * 0.88;
  line.x0 = body[0].x;
}

const textOf = (glyphs: Glyph[], from: number, to: number) =>
  glyphs.slice(from, to).map((g) => g.c).join('');

function firstWordWidth(glyphs: Glyph[], line: Line) {
  let w = 0;
  for (let i = line.from; i < line.to; i++) {
    const g = glyphs[i];
    if (isBlank(g.c)) break;
    w += g.w;
    if (CJK.test(g.c)) return w * 2;
  }
  return w;
}

const lastSolid = (text: string) => text.trimEnd().slice(-1);

/** Whether `next` carries on the same paragraph as `prev`, or was put on a new line on purpose. */
function continues(glyphs: Glyph[], lines: Line[], para: Line[], next: Line) {
  const prev = para[para.length - 1];
  const nextText = textOf(glyphs, next.from, next.to);
  if (BULLET.test(nextText)) return false;
  if (Math.abs(next.size - prev.size) > Math.max(prev.size, next.size) * 0.14) return false;

  const prevText = textOf(glyphs, prev.from, prev.to);
  const open = !ENDS.test(lastSolid(prevText)) && !/[.．]$/.test(prevText.trimEnd());
  const drop = next.base - prev.base;
  if (drop < -prev.size) {
    const flows = /^\s*(?:[a-z]|[\u3400-\u9fff])/.test(nextText);
    return open && flows && prev.x1 - prev.x0 > prev.size * 8 && next.x0 > prev.x0;
  }
  if (drop < prev.size * 0.5 || drop > prev.size * 2.3) return false;
  if (para.length > 1) {
    const usual = prev.base - para[para.length - 2].base;
    if (usual > 0 && drop > usual * 1.4) return false;
  }
  if (next.x1 < prev.x0 || next.x0 > prev.x1) return false;
  if (next.x0 > prev.x0 + prev.size * 4 && prev.x1 - prev.x0 > next.x1 - next.x0) return false;

  const right = Math.max(
    ...lines
      .filter((l) => Math.abs(l.size - prev.size) < prev.size * 0.14 && Math.abs(l.x0 - prev.x0) < prev.size * 4)
      .map((l) => l.x1)
  );
  return prev.x1 + prev.size * 0.3 + firstWordWidth(glyphs, next) > right - prev.size * 0.5;
}

/** Cut one paragraph's glyphs after each sentence end. */
function cutSentences(glyphs: Glyph[], from: number, to: number): Span[] {
  const out: Span[] = [];
  let start = from;
  const skipMarker = (at: number) => {
    const mark = BULLET.exec(textOf(glyphs, at, Math.min(to, at + 12)));
    return mark ? at + Array.from(mark[0]).length : at;
  };
  const push = (end: number) => {
    let a = start === from ? skipMarker(start) : start;
    let b = end;
    while (a < b && isBlank(glyphs[a].c)) a++;
    while (b > a && isBlank(glyphs[b - 1].c)) b--;
    const solid = glyphs.slice(a, b).filter((g) => WORD.test(g.c));
    const onlyNumbers = solid.every((g) => /\p{N}/u.test(g.c));
    if (solid.length >= 2 && !onlyNumbers) out.push({ from: a, to: b });
    start = end;
  };
  const body = skipMarker(from);
  const inBrackets = (at: number) => {
    const before = textOf(glyphs, start, at);
    const depth = (before.match(/[(（]/g)?.length ?? 0) - (before.match(/[)）]/g)?.length ?? 0);
    return depth > 0 && /^[^(（]*[)）]/.test(textOf(glyphs, at, to));
  };
  for (let i = body; i < to; i++) {
    const c = glyphs[i].c;
    let end = i + 1;
    if (ENDS.test(c) || c === '．' || c === '.') {
      while (end < to && (CLOSERS.test(glyphs[end].c) || ENDS.test(glyphs[end].c))) end++;
      if (c === '.' || c === '．') {
        const after = glyphs[end]?.c ?? '';
        const wraps = end < to && glyphs[end].line !== glyphs[i].line;
        const before = textOf(glyphs, Math.max(start, i - 12), i);
        const next = textOf(glyphs, end, Math.min(to, end + 4)).trimStart();
        const boundary = end >= to || isBlank(after) || wraps || CJK.test(after);
        if (!boundary || (end < to && (ABBREVIATION.test(before) || /^[a-z\d,;.]/.test(next)))) continue;
      } else if (/[!?]/.test(c) && end < to && !isBlank(glyphs[end].c) && !CJK.test(glyphs[end].c) && glyphs[end].line === glyphs[i].line) {
        continue;
      }
      if (end < to && (/[，、,;；)）]/.test(glyphs[end].c) || inBrackets(i))) continue;
      push(end);
      i = end - 1;
    }
  }
  if (start < to) push(to);
  return out;
}

export function readPage(
  runs: TextRun[],
  widthOf: (c: string) => number = roughWidth
): PageText {
  const { glyphs, lines } = toLines(runs, widthOf);
  const spans: Span[] = [];
  let para: Line[] = [];
  const flush = () => {
    if (para.length) spans.push(...cutSentences(glyphs, para[0].from, para[para.length - 1].to));
    para = [];
  };
  for (const line of lines) {
    if (para.length && !continues(glyphs, lines, para, line)) flush();
    para.push(line);
  }
  flush();
  return { glyphs, spans };
}

const MATH = /[\u{1d400}-\u{1d7ff}\u2200-\u22ff\u0370-\u03ff=<>+±×÷·^|√∕′]/u;
const FUNCTIONS = /\b(?:arc)?(?:sin|cos|tan|cot|sec|csc|ln|log|lim|min|max|exp|det)\b/gi;

/** A line of mathematics. Its text comes out scrambled, so it is better kept as a picture. */
export function isFormula(glyphs: Glyph[], span: Span): boolean {
  const text = textOf(glyphs, span.from, span.to);
  if (/[\u3400-\u9fff]{2}/.test(text) || /[a-z]{4,}/i.test(text.replace(FUNCTIONS, ''))) return false;
  const solid = Array.from(text).filter((c) => !isBlank(c));
  return solid.length > 1 && solid.filter((c) => MATH.test(c)).length >= solid.length * 0.2;
}

const hull = (boxes: Box[]): Box => {
  const x = Math.min(...boxes.map((b) => b.x));
  const y = Math.min(...boxes.map((b) => b.y));
  return {
    x,
    y,
    w: Math.max(...boxes.map((b) => b.x + b.w)) - x,
    h: Math.max(...boxes.map((b) => b.y + b.h)) - y,
  };
};

/** Fractions print their lower half back to the left of the upper half. */
function isStacked(glyphs: Glyph[], { from, to }: Span): boolean {
  for (let i = from + 1; i < to; i++) {
    const [p, g] = [glyphs[i - 1], glyphs[i]];
    if (p.line === g.line && !isBlank(p.c) && !isBlank(g.c) && g.x < p.x + p.w - g.h * 0.25 && Math.abs(g.y - p.y) > g.h * 0.3)
      return true;
  }
  return false;
}

/**
 * Formulas, and sentences with a fraction or a limit inside, lose their meaning as plain text.
 * For those this gives the area to keep as a picture; ordinary sentences give null.
 */
export function pictureBox({ glyphs, spans }: PageText, start: Span): Box | null {
  const solid = (s: Span) => glyphs.slice(s.from, s.to).filter((g) => !isBlank(g.c)).length;
  const linesOf = (s: Span) => new Set(glyphs.slice(s.from, s.to).map((g) => g.line));
  const touching = (a: Box, b: Box) => {
    const overlap = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
    const gap = Math.max(a.x - (b.x + b.w), b.x - (a.x + a.w));
    const small = Math.min(a.h, b.h);
    return overlap > small * 0.25 && gap < small;
  };
  const taken = [start];
  let math = isFormula(glyphs, start) || isStacked(glyphs, start);
  const rest = new Set(spans.filter((s) => s.from !== start.from));
  for (let k = 0; k < taken.length; k++) {
    const boxes = spanBoxes(glyphs, taken[k]);
    const lines = linesOf(taken[k]);
    for (const s of rest) {
      const piece = isFormula(glyphs, s) || isStacked(glyphs, s) || solid(s) <= 3;
      if ([...linesOf(s)].some((l) => lines.has(l)) && !piece) continue;
      if (!spanBoxes(glyphs, s).some((b) => boxes.some((a) => touching(a, b)))) continue;
      math ||= piece;
      taken.push(s);
      rest.delete(s);
    }
  }
  if (!math) return null;
  const box = hull(taken.flatMap((s) => spanBoxes(glyphs, s)));
  const pad = glyphs[start.from].h * 0.3;
  return { x: box.x - pad, y: box.y - pad, w: box.w + pad * 2, h: box.h + pad * 2 };
}

/** The words of a span as one line: broken Chinese lines join up, broken English words lose the hyphen. */
export function spanText(glyphs: Glyph[], { from, to }: Span): string {
  let out = '';
  for (let i = from; i < to; i++) {
    const g = glyphs[i];
    const prev = glyphs[i - 1];
    if (i > from && prev.line !== g.line) {
      const last = lastSolid(out);
      if (last === '-' && /[a-z]/.test(g.c) && /[a-z]-$/.test(out)) out = out.slice(0, -1);
      else if (!CJK.test(last) || !CJK.test(g.c)) out += ' ';
    }
    out += isBlank(g.c) ? ' ' : g.c;
  }
  return out.replace(/\s+/g, ' ').trim();
}

/** One box per line that the span touches. */
export function spanBoxes(glyphs: Glyph[], { from, to }: Span): Box[] {
  const boxes: (Box & { line: number })[] = [];
  for (let i = from; i < to; i++) {
    const g = glyphs[i];
    const last = boxes[boxes.length - 1];
    if (last && last.line === g.line) {
      const bottom = Math.max(last.y + last.h, g.y + g.h);
      last.y = Math.min(last.y, g.y);
      last.h = bottom - last.y;
      last.w = Math.max(last.w, g.x + g.w - last.x);
    } else if (!isBlank(g.c)) {
      boxes.push({ x: g.x, y: g.y, w: g.w, h: g.h, line: g.line });
    }
  }
  return boxes.map(({ line: _line, ...box }) => box);
}

/** The glyph under a point, or the closest one within about half a line. */
export function glyphAt(glyphs: Glyph[], x: number, y: number, reach = 0.6): number | null {
  let best: number | null = null;
  let bestGap = Infinity;
  glyphs.forEach((g, i) => {
    const dx = Math.max(g.x - x, x - (g.x + g.w), 0);
    const dy = Math.max(g.y - y, y - (g.y + g.h), 0);
    const gap = Math.hypot(dx, dy * 1.5);
    if (gap < bestGap && gap <= g.h * reach) {
      best = i;
      bestGap = gap;
    }
  });
  return best;
}

export const spanAt = (page: PageText, glyph: number) =>
  page.spans.find((s) => glyph >= s.from && glyph < s.to) ?? null;

/** Find a saved quote again, ignoring how spaces and line breaks were written. */
export function findQuote(glyphs: Glyph[], quote: string, within?: Span): Span | null {
  const bare = (s: string) => s.replace(/[\s-]+/g, '');
  const at: number[] = [];
  let text = '';
  glyphs.forEach((g, i) => {
    if (within && (i < within.from || i >= within.to)) return;
    const c = bare(g.c);
    for (let k = 0; k < c.length; k++) at.push(i);
    text += c;
  });
  const wanted = bare(quote);
  const found = wanted ? text.indexOf(wanted) : -1;
  return found < 0 ? null : { from: at[found], to: at[found + wanted.length - 1] + 1 };
}
