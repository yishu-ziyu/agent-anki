import { CJK, findQuote, glyphsText, spanText, timesBefore, type Box, type PageText, type Span } from './lectureText.js';
import { heard, turnsIt, type Line } from './recite.js';
import type { DrillPlan } from './types.js';

/** From light to heavy. Each one takes more away from the page. */
export const WEIGHTS = [
  { name: '填词', does: '说出盖住的词。' },
  { name: '补半句', does: '说完后半句，意思对就行。' },
  { name: '讲明白', does: '用自己的话讲，不用照原文。' },
] as const;

/** Why a page is not asked about, and what can be done with it instead. */
export const UNFIT: Record<string, [string, string]> = {
  表格: ['只有表格或图，没有整句的话，不适合考。', '在表上拖个框，就把它剪成一张卡；在那张卡上再拖个框，就把那一格盖住。'],
  出题: ['只出了题，没写答案，考不了。', '翻到写着答案的那一页，再按「考我这页」。'],
  安排: ['是课程安排，没有要记的内容。', '翻到讲内容的那一页，再按「考我这页」。'],
  讲解: ['没有挑出能考的句子。', '点一句，就把它做成一张卡。'],
};

/** Share of right answers that moves a page up to the next weight. */
export const PASS = 0.75;
/** A round stays short enough to finish in one go. */
const MOST = 8;
/** A word printed on more other places than this gives itself away, so it is not asked. */
const ELSEWHERE = 3;

export interface Step {
  /** The sentences the answer is in. */
  lines: Line[];
  /** The question; empty when something on the page is covered instead. */
  ask: string;
  /** The first one is what is asked; the rest are the same words printed elsewhere on the page. */
  hide: Span[];
  /** A formula printed as a picture under the sentence, which would give the answer away. */
  picture: Box | null;
  /** What the learner sees, for the judge: the sentence with ____, or the question. */
  shown: string;
  hidden: string;
}

const bare = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}%]/gu, '');
const trimEnd = (s: string) => s.replace(/[\s。．.，,；;：:、!！?？]+$/u, '');

function everywhere(text: PageText, word: string): Span[] {
  const found: Span[] = [];
  for (let nth = 0; ; nth++) {
    const at = findQuote(text.glyphs, word, undefined, nth);
    if (!at || (found.length && at.from <= found[found.length - 1].from)) return found;
    found.push(at);
  }
}

/** Words like "增加" or "decrease" come up everywhere without giving the answer; a term does give it. */
const isTerm = (word: string) => (CJK.test(word) ? !turnsIt(word) : /\s|\d|[A-Z]/.test(word));

const inside = (a: Span, b: Span) => a.from >= b.from && a.to <= b.to;
const overlap = (a: Span, b: Span) => a.from < b.to && b.from < a.to;

/** Two-letter pieces, to tell whether a formula or a label says the same as the hidden words. */
const pairs = (s: string) => {
  const c = Array.from(bare(s));
  return c.slice(1).map((x, i) => c[i] + x);
};

interface Page {
  lines: Line[];
  text: PageText;
  pictures: (Box | null)[];
}

function wordSteps(plan: DrillPlan, { lines, text, pictures }: Page): Step[] {
  const make = (most: number) => {
    const steps: Step[] = [];
    for (const point of plan.points) {
      const line = lines[point.line];
      for (const word of point.words.slice(0, most)) {
        const own = findQuote(text.glyphs, word, line.span);
        if (!own || steps.some((s) => bare(s.hidden) === bare(word))) continue;
        // "If a ____ in income leads to a ____ in demand" can be filled in either way.
        const same = everywhere(text, word).filter((s) => s.from !== own.from);
        const here = same.filter((s) => inside(s, line.span));
        if (here.length && turnsIt(word)) continue;
        const others = [...(isTerm(word) ? same : here)];
        // A title "纳什均衡" gives "纳什均衡点" away.
        const near = text.spans.filter((s) => {
          const said = bare(glyphsText(text.glyphs, s));
          return !overlap(s, line.span) && said.length > 2 && said.length >= bare(word).length * 0.6 && said.length < bare(word).length && bare(word).includes(said);
        });
        others.push(...near.filter((s) => !others.some((o) => overlap(o, s))));
        if (others.length > ELSEWHERE) continue;
        steps.push({
          lines: [line],
          ask: '',
          hide: [own, ...others],
          picture: pictures[point.line],
          shown: line.text.split(word).join('____'),
          hidden: word,
        });
      }
    }
    return steps;
  };
  const all = make(2);
  return (all.length > MOST ? make(1) : all).slice(0, MOST);
}

function halfSteps(plan: DrillPlan, { lines, text, pictures }: Page): Step[] {
  return plan.points
    .flatMap((point): Step[] => {
      const line = lines[point.line];
      const kept = point.keep && findQuote(text.glyphs, point.keep, line.span);
      if (!kept) return [];
      const rest = { from: kept.to, to: line.span.to };
      const hidden = trimEnd(line.text.slice(point.keep.length)).trim();
      if (!hidden) return [];
      const known = new Set(pairs(hidden));
      const echoes = text.spans.filter((s) => {
        if (overlap(s, line.span)) return false;
        const p = pairs(glyphsText(text.glyphs, s));
        return p.length > 2 && p.filter((x) => known.has(x)).length >= p.length * 0.8;
      });
      return [{ lines: [line], ask: '', hide: [rest, ...echoes], picture: pictures[point.line], shown: `${point.keep}____`, hidden }];
    })
    .slice(0, MOST);
}

export function stepsFor(plan: DrillPlan, page: Page, weight: number): Step[] {
  if (weight === 0) return wordSteps(plan, page);
  if (weight === 1) return halfSteps(plan, page);
  return plan.questions.map((q) => ({
    lines: q.lines.map((n) => page.lines[n]),
    ask: q.ask,
    hide: [],
    picture: null,
    shown: q.ask,
    hidden: q.answer,
  }));
}

/** Plainly right without asking anyone. Everything else goes to the AI, since other words can be right too. */
export function plainlyRight(step: Step, said: string): boolean {
  if (step.ask) return false;
  const [a, b] = [bare(said), bare(step.hidden)];
  if (a === b) return true;
  return heard([step.hidden], said)[0] && a.length < b.length * 2 + 6;
}

/** The card a missed step becomes. */
export function cardOf({ lines: [line], ask, hidden, hide }: Step, text: PageText) {
  if (ask) return { quote: line.text, draft: { question: ask, answer: hidden } };
  const before = spanText(text.glyphs, { from: line.span.from, to: hide[0].from });
  return { quote: line.text, blank: hidden, nth: timesBefore(before, hidden) };
}
