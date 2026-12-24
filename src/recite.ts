import { CJK, pictureBox, spanBoxes, spanText, type PageText, type Span } from './lectureText.js';

/** One sentence to say from memory. */
export interface Line {
  span: Span;
  text: string;
}

const LETTER = /[\p{L}\p{N}]/u;
const HEADING = /^\d+(?:\.\d+)+\s|[:：]$|[(（]\d+\/\d+[)）]$/;
const size = (s: string) =>
  Array.from(s.matchAll(/[\u3400-\u9fff]|[\p{L}\p{N}]+/gu)).reduce((n, [w]) => n + (CJK.test(w) ? 1 : 2), 0);

/**
 * The sentences of a page worth covering. Titles, page numbers, single words and formulas stay
 * readable: they are the cues, and nobody recites them.
 */
export function linesToRecite(text: PageText, pageHeight: number): Line[] {
  const heights = text.glyphs.filter((g) => LETTER.test(g.c)).map((g) => g.h).sort((a, b) => a - b);
  const usual = heights[Math.floor(heights.length / 2)] ?? 0;
  return text.spans.flatMap((span) => {
    const first = text.glyphs[span.from];
    const said = spanText(text.glyphs, span);
    if (size(said) < 7 || !LETTER.test(said) || pictureBox(text, span)) return [];
    const title = first.h > usual * 1.2 && first.y < pageHeight * 0.25 && size(said) < 20 && !/[，。；,;]/.test(said);
    if (title || HEADING.test(said)) return [];
    if (first.y > pageHeight * 0.93 || first.y + first.h < pageHeight * 0.05) return [];
    return [{ span, text: said }];
  });
}

const FILLER = new Set('的了是在和就会将使其这那种个等一也都把被所而与及或并于对则为呢吧啊嗯呃'.split(''));
const SMALL = new Set(
  'a an the of to is are was were be been in on at by for from and or that this these those it its as with which will can we they their there then so'.split(' ')
);
/** Swapping one of these turns a sentence into its opposite, so they are never guessed at. */
const OPPOSITES = [
  '大多高增升涨加强长快富正上前内有先入买左赢',
  '小少低减降跌减弱短慢缺负下后外无后出卖右输',
];
const SIGNS = new Set([...OPPOSITES.join(''), ...'不没非未否除乘']);
const SIGN_WORDS = new Set(
  'not no never without increase increases increased decrease decreases decreased rise rises fall falls higher lower high low more less fewer greater smaller large small positive negative above below before after'.split(' ')
);

interface Token {
  t: string;
  weight: number;
  filler: boolean;
  sign: boolean;
}

const DIGITS = '零一二三四五六七八九';
/** 一百二十 and 百分之三十 as the page would print them, since people say numbers and pages show digits. */
function printNumbers(s: string) {
  const value = (n: string) => {
    let total = 0;
    let digit = 0;
    for (const c of n) {
      const d = DIGITS.indexOf(c === '两' ? '二' : c);
      if (d >= 0) digit = d;
      else {
        total += (digit || 1) * (c === '十' ? 10 : c === '百' ? 100 : 1000);
        digit = 0;
      }
    }
    return total + digit;
  };
  return s
    .replace(/百分之([零一二两三四五六七八九十百]+)/g, (_, n) => `${value(n)}%`)
    .replace(/[一二两三四五六七八九十][零一二两三四五六七八九十百千]*[十百千][零一二三四五六七八九十百千]*/g, (n) => String(value(n)));
}

function tokens(s: string): Token[] {
  const text = printNumbers(s.normalize('NFKC').toLowerCase());
  return Array.from(text.matchAll(/[\u3040-\u30ff\u3400-\u9fff]|\d+(?:\.\d+)?%?|\p{L}+(?:'\p{L}+)?/gu), (m) => {
    const raw = m[0];
    const cjk = CJK.test(raw);
    const number = /^\d/.test(raw);
    const filler = FILLER.has(raw) || SMALL.has(raw);
    const word = cjk || number || raw.length < 5 ? raw : raw.replace(/(?:ies|es|s|ed|ing)$/, '');
    return {
      t: number ? raw.replace('%', '') : word,
      filler,
      weight: filler ? 0.15 : 1,
      sign: number || (cjk ? SIGNS.has(raw) : SIGN_WORDS.has(raw)),
    };
  });
}

const PASS = 0.72;
/** Words the learner puts in between cost a little, so that a match cannot be scraped together from a whole page. */
const EXTRA = 0.12;

/** Share of `line`'s weight that `said` holds in the same order, and which words were left out, put in or swapped. */
function bestMatch(line: Token[], said: Token[]) {
  const [n, m] = [line.length, said.length];
  const score = Array.from({ length: n + 1 }, () => new Float32Array(m + 1));
  for (let i = 1; i <= n; i++)
    for (let j = 1; j <= m; j++) {
      const hit = line[i - 1].t === said[j - 1].t ? score[i - 1][j - 1] + line[i - 1].weight : 0;
      score[i][j] = Math.max(hit, score[i - 1][j], score[i][j - 1] - EXTRA * said[j - 1].weight, 0);
    }
  let end = 0;
  for (let j = 1; j <= m; j++) if (score[n][j] > score[n][end]) end = j;
  let [i, j] = [n, end];
  const missed: Token[] = [];
  const added: Token[] = [];
  let got = 0;
  /** Another word said in the place of one of the line's own: consumer for producer. */
  let swapped = false;
  let gone: Token[] = [];
  let instead: Token[] = [];
  const settle = () => {
    const least = (list: Token[]) => list.reduce((n, x) => n + (x.filler ? 0 : CJK.test(x.t) ? 1 : 2), 0);
    if (least(gone) >= 2 && least(instead) >= 2) swapped = true;
    gone = [];
    instead = [];
  };
  while (i > 0 && j > 0 && score[i][j] > 0) {
    const [a, b] = [line[i - 1], said[j - 1]];
    if (a.t === b.t && Math.abs(score[i][j] - score[i - 1][j - 1] - a.weight) < 1e-4) {
      got += a.weight;
      settle();
      i--;
      j--;
    } else if (Math.abs(score[i][j] - score[i - 1][j]) < 1e-4) {
      missed.push(a);
      gone.push(a);
      i--;
    } else {
      added.push(b);
      instead.push(b);
      j--;
    }
  }
  missed.push(...line.slice(0, i));
  return { got, missed, added, swapped };
}

/**
 * Which lines were said, judged from the words alone. It only says yes when it is sure: nearly all
 * the words in the same order, every number there, and no word of opposite meaning swapped.
 * Anything said in the learner's own words is left for the AI to judge.
 */
export function heard(lines: string[], said: string): boolean[] {
  const all = lines.map(tokens);
  const spoken = tokens(said);
  const seenIn = new Map<string, number>();
  for (const line of all) for (const t of new Set(line.map((x) => x.t))) seenIn.set(t, (seenIn.get(t) ?? 0) + 1);
  return all.map((line) => {
    // A word that many lines share says little about which of them was meant.
    const weighed = line.map((x) => ({ ...x, weight: x.weight / Math.sqrt(seenIn.get(x.t)!) }));
    const total = weighed.reduce((sum, x) => sum + x.weight, 0);
    if (!total || !spoken.length) return false;
    const { got, missed, added, swapped } = bestMatch(weighed, spoken);
    return got / total >= PASS && !swapped && !missed.some((x) => x.sign) && !added.some((x) => x.sign);
  });
}

const bare = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** Where in what was said the verdict's words end, or -1 when the learner never said them. */
export function endOfWords(said: string, words: string): number {
  const wanted = bare(words);
  if (wanted.length < 2) return -1;
  const at = bare(said).indexOf(wanted);
  return at < 0 ? -1 : at + wanted.length;
}
export const lengthSaid = (said: string) => bare(said).length;

/** The first `count` characters of a line, or whole words where it is not Chinese. */
export function hintSpan(text: PageText, { span }: Line, count: number): Span {
  const { glyphs } = text;
  let from = span.from;
  while (from < span.to && !LETTER.test(glyphs[from].c)) from++;
  let to = from;
  for (let k = 0; k < count && to < span.to; k++) {
    while (to < span.to && !LETTER.test(glyphs[to].c)) to++;
    if (to < span.to && CJK.test(glyphs[to].c)) to++;
    else while (to < span.to && LETTER.test(glyphs[to].c) && !CJK.test(glyphs[to].c)) to++;
  }
  return { from: span.from, to };
}

/** What to paint over a line after its first characters were given away. */
export function coverBoxes(text: PageText, line: Line, shown: number) {
  const from = shown ? hintSpan(text, line, shown).to : line.span.from;
  return spanBoxes(text.glyphs, { from, to: line.span.to }).map((b) => ({
    x: b.x - b.h * 0.06,
    y: b.y - b.h * 0.12,
    w: b.w + b.h * 0.12,
    h: b.h * 1.24,
  }));
}
