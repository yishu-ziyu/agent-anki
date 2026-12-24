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
  /** The full sentence, when a formula on its own line splits it into parts. */
  whole?: { from: number; to: number };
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
  /** Where the characters standing on the baseline end; fractions and limits are stacked after it. */
  main: number;
}

export const CJK = /[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/;
const WORD = /[\p{L}\p{N}]/u;
const ENDS = /[。！？!?]/;
const CLOSERS = /[”’」』）)\]】》"']/;
const BULLET = /^[\s]*(?:[•●○◦▪■□◆◇►▶➢➤✓✔✗✘❖◼◻◾⚫⚪‣⁃·*\uf000-\uf0ff]|[-–—](?=\s)|[(（]?(?:\d{1,2}|[a-zA-Z]|[一二三四五六七八九十]{1,3})\s?[)）、]|\d{1,2}[.．](?!\d)|\d{1,2}[o°º](?=\s)|[①-⑳])/;
const ITEM = /^\s*(?:例|性质|定理|定义|引理|推论|命题|结论|习题|问题)\s?\d/;
const ABBREVIATION =
  /(?:^|[\s(（：:，,“"])(?:e\.g|i\.e|etc|vs|cf|al|ex|figs?|eqs?|no|pp?|dr|mr|mrs|prof|st|ch|chaps?|sects?|refs?|vol|int|proc|phys|rev|lett|[A-Z])$/i;
const LETTER_END = /(?:^|[^.\p{L}])\p{L}$/u;
const STARTER =
  /^(?:The|This|That|These|Those|Then|There|Therefore|Thus|A|An|As|At|By|For|From|Hence|However|If|In|It|Let|Note|On|Our|Since|So|To|We|When|While|With)[\s,]/;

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

const script = (from: string, to: string) => {
  const target = Array.from(to);
  return Object.fromEntries(Array.from(from).map((c, i) => [c, target[i]])) as Record<string, string | undefined>;
};
const RAISED = script('0123456789+−-ni', '⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁻ⁿⁱ');
const LOWERED = script('0123456789+−-', '₀₁₂₃₄₅₆₇₈₉₊₋₋');
/** Word writes every letter of a formula twice into the PDF. */
const DOUBLED = /^(?:[^\u{1d400}-\u{1d7ff}]|([\u{1d400}-\u{1d7ff}])\1)+$/u;

const NUMBERS = /^[\d\s,，./−-]+$/;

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
    let chars = Array.from(DOUBLED.test(run.str) ? run.str.replace(/([\u{1d400}-\u{1d7ff}])\1/gu, '$1') : run.str);

    const near: Line | null = line;
    const sofar = near ? textOf(glyphs, near.from, near.to) : '';
    const bullet = near !== null && !sofar.replace(BULLET, '').trim();
    const gap = near ? e - near.x1 : 0;
    const big = near ? Math.max(near.size, size) : size;
    const shift = near ? base - near.base : 0;
    const small = near !== null && !bullet && size < near.size * 0.85;
    const cells = gap > size * 0.9 && /[,，]/.test(sofar) && NUMBERS.test(sofar) && NUMBERS.test(run.str);
    const stacked = near !== null && Math.abs(shift) > big * 0.1;
    const lateLimit = small && stacked && near !== null && e > near.x0 && /[∫∑∏]/.test(sofar);
    const level = run.line !== undefined && run.line === lineOf;
    const same =
      near !== null &&
      !cells &&
      (run.line === undefined || level) &&
      (level || Math.abs(shift) < big * (run.str === '√' ? 1.8 : small ? 1.25 : 0.85)) &&
      gap < big * (glyphs[glyphs.length - 1].h < near.size * 0.95 ? 2.2 : 1.5) &&
      (gap > -big * 0.6 || lateLimit || (stacked && e > near.main - big * 0.6));
    lineOf = run.line;
    if (!same || !near) {
      line = { from: glyphs.length, to: glyphs.length, x0: e, x1: e, base, size, main: e };
      lines.push(line);
      pendingSpace = false;
    } else if (
      bullet ||
      size > near.size * 1.05 ||
      (size > near.size * 0.95 && run.width > (near.x1 - near.x0) * 2 && !stacked)
    ) {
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
    const scripts = shift < 0 ? RAISED : LOWERED;
    if (small && same && stacked && chars.every((c) => scripts[c])) chars = chars.map((c) => scripts[c]!);
    const weights = chars.map(widthOf);
    const total = weights.reduce((s, w) => s + w, 0) || 1;
    let x = e;
    chars.forEach((c, i) => {
      const w = (run.width * weights[i]) / total;
      glyphs.push({ c, x, y: base - size * 0.88, w, h: size * 1.12, line: lines.length - 1 });
      x += w;
    });
    row.to = glyphs.length;
    row.x1 = Math.max(row.x1, e + run.width);
    if (Math.abs(base - row.base) < row.size * 0.15 && size > row.size * 0.85) row.main = row.x1;
  }
  const whole = joinLeading(glyphs, lines);
  for (const l of whole) settleLine(glyphs, l);
  return { glyphs, lines: whole };
}

/** A line that opens with a fraction starts with a small upper half, printed before the rest of the line. */
function joinLeading(glyphs: Glyph[], lines: Line[]) {
  const out: Line[] = [];
  for (const line of lines) {
    const prev = out[out.length - 1];
    const opens =
      prev &&
      prev.size < line.size * 0.85 &&
      Math.abs(prev.base - line.base) < line.size &&
      Math.abs(prev.x0 - line.x0) < line.size * 3;
    if (opens) {
      for (let i = line.from; i < line.to; i++) glyphs[i].line = glyphs[prev.from].line;
      out[out.length - 1] = { ...line, from: prev.from, x0: Math.min(prev.x0, line.x0), x1: Math.max(prev.x1, line.x1) };
    } else out.push(line);
  }
  return out;
}

/** Measure a line by its words, so a big bullet or a small footnote mark does not count. */
function settleLine(glyphs: Glyph[], line: Line) {
  const mark = BULLET.exec(textOf(glyphs, line.from, line.to));
  const body = glyphs.slice(line.from + (mark ? Array.from(mark[0]).length : 0), line.to).filter((g) => !isBlank(g.c));
  if (!body.length) return;
  const places = new Map<string, { g: Glyph; area: number }>();
  for (const g of body) {
    const key = `${g.h.toFixed(1)} ${g.y.toFixed(1)}`;
    const place = places.get(key) ?? { g, area: 0 };
    place.area += g.w * g.h;
    places.set(key, place);
  }
  const usual = [...places.values()].reduce((a, b) => (b.area > a.area ? b : a)).g;
  line.size = usual.h / 1.12;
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

const WORDS = /(?<![\u0370-\u03ff∆∇a-z])[a-z]{4,}|[\u3400-\u9fff]{2}/i;

/** The formula lines at the end of a paragraph, back to the last line with words in it. */
function formulaTail(glyphs: Glyph[], para: Line[]) {
  let at = para.length;
  while (at > 0 && !WORDS.test(textOf(glyphs, para[at - 1].from, para[at - 1].to).replace(FUNCTIONS, ''))) at--;
  const tail = para.slice(at);
  return tail.some((l) => isFormula(glyphs, l)) ? tail : [];
}

/** Whether `next` is one more piece of the formula: a big bracket, a limit, the lower half of a fraction. */
function isPiece(glyphs: Glyph[], tail: Line[], next: Line) {
  if (!tail.length || WORDS.test(textOf(glyphs, next.from, next.to).replace(FUNCTIONS, ''))) return false;
  const all = hull(tail.flatMap((l) => spanBoxes(glyphs, l)));
  const box = hull(spanBoxes(glyphs, next));
  const size = Math.max(...tail.map((l) => l.size));
  const overlap = Math.min(all.y + all.h, box.y + box.h) - Math.max(all.y, box.y);
  const chars = textOf(glyphs, next.from, next.to).replace(/\s/g, '');
  const reach = /^[()[\]{}|⎛-⎭]$/.test(chars) ? -size * 2 : Array.from(chars).length <= 4 || next.size < size * 0.85 ? -size * 0.6 : box.h * 0.5;
  const drop = next.base - tail[tail.length - 1].base;
  const nextCase = box.x > all.x + size * 2 && drop > 0 && drop < size * 1.6;
  return box.x > all.x - size * 2 && box.x < all.x + all.w + size * 3 && (overlap > reach || nextCase);
}

const LABEL = /^\s*[(（][A-Z]?\d+(?:\.\d+)*[)）]\s*$/;
const OPEN_END = /[+−\-=≤≥<>·×∗*(（[,，]$/;
const OPERATOR = /^\s*[=+−≤≥<>≈≡∈·×⋅]/;

/** Whether `next` belongs to the sentence or formula that `para` has begun. */
function continues(glyphs: Glyph[], lines: Line[], para: Line[], next: Line, after?: Line) {
  const prev = para[para.length - 1];
  const text = (l: Line) => textOf(glyphs, l.from, l.to);
  const nextText = text(next);
  if (BULLET.test(nextText) || ITEM.test(nextText)) return false;
  const math = isFormula(glyphs, next);
  const tail = formulaTail(glyphs, para);
  const mathBefore = tail.length > 0;
  if (isPiece(glyphs, tail, next)) return true;
  const away = Math.abs(next.base - prev.base);
  if (mathBefore || math) {
    if (away > Math.max(prev.size, next.size) * 4) return false;
    if (mathBefore && LABEL.test(nextText)) return away < prev.size * 2;
    const formula = [...tail].reverse().find((l) => !LABEL.test(text(l)));
    const before = text(formula ?? prev).trimEnd();
    const unfinished = OPEN_END.test(before) && !/[,，]$/.test(before);
    if (math && mathBefore) return OPERATOR.test(nextText) || unfinished;
    if (math) {
      const led = !ENDS.test(lastSolid(before)) && !/[.．;；]$/.test(before);
      return led && next.base > prev.base && next.x1 > para[0].x0 && next.x0 > para[0].x0 - prev.size * 3;
    }
    if (unfinished) return true;
    const led = tail.length < para.length && !/[.。．;；]$/.test(before);
    return led && (/^\s*[a-z]/.test(nextText) || (/[,，]$/.test(before) && CJK.test(nextText.trim()[0])));
  }
  if (Math.abs(next.size - prev.size) > Math.max(prev.size, next.size) * 0.14) return false;

  const prevText = text(prev);
  if (/^[\s\d.]*$|(?:[.·…]\s*){4,}\d*\s*$/.test(prevText)) return false;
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
  } else if (
    after &&
    !/[a-z,，、-]\s*$/.test(prevText) &&
    Math.abs(after.size - next.size) < next.size * 0.05 &&
    Math.abs(after.x0 - next.x0) < next.size
  ) {
    const inside = after.base - next.base;
    if (inside > next.size && drop > inside * 1.2) return false;
  }
  if (next.x1 < prev.x0 || next.x0 > prev.x1) return false;
  if (next.x0 > prev.x0 + prev.size * 4 && prev.x1 - prev.x0 > next.x1 - next.x0) return false;
  const prose = !/[=_{}#]/.test(prevText + nextText) && /(?:[A-Za-z’'-]+,? ){4}/.test(prevText);
  if (prose && /[a-z,]$/.test(prevText.trimEnd()) && /^\s*[a-z]+(?:[\s,.;:)]|$)/.test(nextText)) return true;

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
    const solid = glyphs.slice(a, b).filter((g) => WORD.test(g.c));
    const onlyNumbers = solid.every((g) => /\p{N}/u.test(g.c)) && !/[,，%]/.test(textOf(glyphs, a, b));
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
        const next = textOf(glyphs, end, Math.min(to, end + 12)).trimStart();
        if (/\.\s$/.test(before) && end < to) continue;
        const boundary = end >= to || isBlank(after) || wraps || CJK.test(after);
        const abbreviated = ABBREVIATION.test(before) && !(LETTER_END.test(before) && STARTER.test(next));
        if (!boundary || (end < to && (abbreviated || /^[a-z\d,;.]/.test(next)))) continue;
      } else if (/[!?]/.test(c) && end < to && !isBlank(glyphs[end].c) && !CJK.test(glyphs[end].c) && glyphs[end].line === glyphs[i].line) {
        continue;
      }
      if (end < to && (/[，、,;；)）]/.test(glyphs[end].c) || inBrackets(end))) continue;
      push(end);
      i = end - 1;
    }
  }
  if (start < to) push(to);
  return out;
}

/** `whole` says that the runs are known to be one paragraph, so its lines always join. */
export function readPage(
  runs: TextRun[],
  widthOf: (c: string) => number = roughWidth,
  whole = false
): PageText {
  const { glyphs, lines } = toLines(runs, widthOf);
  const spans: Span[] = [];
  let para: Line[] = [];
  const flush = () => {
    if (para.length) {
      const sentences = cutSentences(glyphs, para[0].from, para[para.length - 1].to);
      spans.push(...sentences.flatMap((s) => splitAtFormulas(glyphs, para, s)));
    }
    para = [];
  };
  lines.forEach((line, i) => {
    if (para.length && !whole && !continues(glyphs, lines, para, line, lines[i + 1])) flush();
    para.push(line);
  });
  flush();
  return { glyphs, spans };
}

/** A formula on its own line can be tapped alone; the words around it stay tied to the whole sentence. */
function splitAtFormulas(glyphs: Glyph[], para: Line[], sentence: Span): Span[] {
  const math = para.map((l) => isFormula(glyphs, l));
  if (math.every((m) => m) || !math.some((m) => m)) return [sentence];
  const parts: { from: number; to: number; math: boolean }[] = [];
  para.forEach((l, i) => {
    const from = Math.max(l.from, sentence.from);
    const to = Math.min(l.to, sentence.to);
    if (from >= to) return;
    const last = parts[parts.length - 1];
    const word = WORDS.test(textOf(glyphs, l.from, l.to).replace(FUNCTIONS, ''));
    if (last && (last.math ? !word : !math[i])) last.to = to;
    else parts.push({ from, to, math: math[i] });
  });
  if (parts.length < 2) return [sentence];
  return parts.map(({ from, to, math }) => (math ? { from, to } : { from, to, whole: sentence }));
}

const MATH = /[\u{1d400}-\u{1d7ff}\u2200-\u22ff\u0370-\u03ff=<>+±×÷·^|√∕′]/u;
const SCRIPT = /[/\u2070-\u209f¹²³]/;
const FUNCTIONS = /\b(?:(?:arc)?(?:sin|cos|tan|cot|sec|csc|ln|log|lim|min|max|exp|det|diag)|minimize|maximize|subject to)\b/gi;

/** A line of mathematics. Its text comes out scrambled, so it is better kept as a picture. */
export function isFormula(glyphs: Glyph[], span: Span): boolean {
  const text = textOf(glyphs, span.from, span.to);
  if (WORDS.test(text.replace(FUNCTIONS, '')) || NUMBERS.test(text)) return false;
  if (/^\s*[=≤≥≈]/.test(text)) return true;
  const solid = Array.from(text).filter((c) => !isBlank(c) && !/[.,;:()]/.test(c));
  const signs = solid.filter((c) => MATH.test(c)).length;
  const scripts = solid.filter((c) => SCRIPT.test(c)).length;
  return solid.length > 1 && signs > 0 && signs + scripts >= solid.length * 0.2;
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

/** Fractions, and sums with limits, print their lower half back to the left, under the upper half. */
function isStacked(glyphs: Glyph[], { from, to }: Span): boolean {
  for (let i = from + 1; i < to; i++) {
    const [p, g] = [glyphs[i - 1], glyphs[i]];
    if (p.line !== g.line || isBlank(p.c) || isBlank(g.c) || g.x > p.x + p.w - g.h * 0.25) continue;
    const step = Math.abs(g.y - p.y) / g.h;
    const limits = glyphs.slice(Math.max(from, i - 6), i).some((b) => /[∑∏∫⋃⋂]/.test(b.c));
    if (step > (limits ? 0.5 : 0.9)) return true;
  }
  return false;
}

/**
 * Formulas, and sentences with a fraction or a limit inside, lose their meaning as plain text.
 * For those this gives the area to keep as a picture; ordinary sentences give null.
 */
export function pictureBox({ glyphs, spans }: PageText, start: Span): Box | null {
  const formula = isFormula(glyphs, start);
  if (!formula && !start.whole && !isStacked(glyphs, start)) return null;
  const range = start.whole ?? start;
  const boxes = spanBoxes(glyphs, range);
  const loose = (a: Box, b: Box) => {
    const overlap = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
    const gap = Math.max(a.x - (b.x + b.w), b.x - (a.x + a.w));
    const low = Math.min(a.h, b.h);
    return overlap > low * 0.5 && gap < low;
  };
  if (formula)
    for (const s of spans) {
      if (s.from >= range.from && s.from < range.to) continue;
      const near = spanBoxes(glyphs, s);
      const solid = glyphs.slice(s.from, s.to).filter((g) => !isBlank(g.c)).length;
      if ((solid <= 3 || isFormula(glyphs, s)) && near.some((b) => boxes.some((a) => loose(a, b)))) boxes.push(...near);
    }
  const box = hull(boxes);
  const h = glyphs[start.from].h;
  const pad = h * (formula ? 0.3 : 0.15);
  const tall = formula && /[∑∏∫]/.test(textOf(glyphs, start.from, start.to)) ? h * 0.15 : 0;
  return { x: box.x - pad, y: box.y - pad - tall, w: box.w + pad * 2, h: box.h + (pad + tall) * 2 };
}

const pageWords = new WeakMap<Glyph[], string>();

/** Whether the hyphen at a line end belongs to the word: "cost-|effectively", but not "optimiza-|tion". */
function keepsHyphen(glyphs: Glyph[], before: string, after: string) {
  const first = /[a-z]+$/i.exec(before)?.[0].toLowerCase() ?? '';
  const second = /^[a-z]+/.exec(after)?.[0] ?? '';
  let words = pageWords.get(glyphs);
  if (words === undefined) {
    words = glyphs.map((g, i) => (glyphs[i - 1]?.line === g.line ? g.c : ` ${g.c}`)).join('').toLowerCase();
    pageWords.set(glyphs, words);
  }
  const has = (pattern: string) => new RegExp(`(?<![a-z])${pattern}(?![a-z])`).test(words);
  if (has(first + second)) return false;
  if (has(`${first}-[a-z]{2,}`)) return true;
  return first.length > 3 && has(`${first}(?!-)`) && !/^(?:ing|ed|er|ers|ly|ment|ments|tion|al|able|ness|s|ity|ive)$/.test(second);
}

/** The words of a span as one line: broken Chinese lines join up, broken English words lose the hyphen. */
export function spanText(glyphs: Glyph[], { from, to }: Span): string {
  let out = '';
  for (let i = from; i < to; i++) {
    const g = glyphs[i];
    const prev = glyphs[i - 1];
    if (i > from && prev.line !== g.line) {
      const last = lastSolid(out);
      const hyphenated = last === '-' && /[a-z\d]-$/i.test(out) && WORD.test(g.c);
      if (hyphenated) {
        const word = /[a-z]-$/.test(out) && /[a-z]/.test(g.c);
        if (word && !keepsHyphen(glyphs, out.slice(0, -1), textOf(glyphs, i, i + 20))) out = out.slice(0, -1);
      } else if (!CJK.test(last) || !CJK.test(g.c)) out += ' ';
    }
    out += isBlank(g.c) ? ' ' : g.c;
  }
  return out.replace(/(?:\s*[.．…·]){4,}\s*$/, '').replace(/\s+/g, ' ').trim();
}

/** The characters as they stand, without joining lines. */
export const glyphsText = (glyphs: Glyph[], { from, to }: Span) => textOf(glyphs, from, to);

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

/** The sentence a character belongs to; a bullet or number stands for the text it introduces. */
export function spanAt({ glyphs, spans }: PageText, glyph: number): Span | null {
  const g = glyphs[glyph];
  const introduced = (s: Span) => {
    const first = glyphs[s.from];
    const ahead = first.x - g.x;
    return s.from > glyph && Math.abs(first.y - g.y) < first.h * 0.5 && ahead > 0 && ahead < first.h * 4;
  };
  return spans.find((s) => glyph >= s.from && glyph < s.to) ?? spans.find(introduced) ?? null;
}

/** How many times `word` comes before position `at`, so that the right one of several can be found again. */
export const timesBefore = (text: string, word: string, at = text.length) => text.slice(0, at).split(word).length - 1;

/** Find a saved quote again, ignoring how spaces and line breaks were written. */
export function findQuote(glyphs: Glyph[], quote: string, within?: Span, nth = 0): Span | null {
  const bare = (s: string) => s.normalize('NFKC').replace(/[\s−-]+/g, '');
  const at: number[] = [];
  let text = '';
  glyphs.forEach((g, i) => {
    if (within && (i < within.from || i >= within.to)) return;
    const c = bare(g.c);
    for (let k = 0; k < c.length; k++) at.push(i);
    text += c;
  });
  const wanted = bare(quote);
  let found = wanted ? text.indexOf(wanted) : -1;
  for (let k = 0; k < nth; k++) {
    const next = text.indexOf(wanted, found + wanted.length);
    if (found < 0 || next < 0) break;
    found = next;
  }
  return found < 0 ? null : { from: at[found], to: at[found + wanted.length - 1] + 1 };
}
