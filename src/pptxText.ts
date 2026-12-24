import { fontFamily, setLines, type Font, type Measure, type Piece, type SetLine } from './office.js';
import { kid, kids } from './pptxShape.js';
import { css, type Color, type Part, type Theme } from './pptxTheme.js';

const EMU = 12700;
const CJK = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/;
/** Marks both scripts use; they follow the letters next to them. */
const SHARED = /[“”‘’…—·§°±×÷①-⑳]/;

const WINGDINGS: Record<string, string> = {
  l: '●', n: '■', u: '◆', q: '□', o: '□', p: '□', r: '□', m: '○', '¡': '○', '§': '▪', v: '❖', w: '◆', 'Ø': '➢', 'ü': '✓', 'û': '✗', 'à': '→',
  'ß': '←', 'á': '↑', 'â': '↓', 'è': '➔', 'ð': '⇨', 'ó': '⇔', '³': '⑨', F: '☞', J: '☺', L: '☹', 'þ': '☑', 'ý': '☒', '¨': '▫', 'Ÿ': '•', '²': '⍟', '«': '★', '¬': '✩',
};
const SYMBOL_FROM = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"$\'@\\^`~¡¢£¤¥¦«¬\u00ad®¯°±²³´µ¶·¸¹º»¼ÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖ×ØÙÚÛÜÝÞàáñå';
const SYMBOL_TO = 'αβχδεφγηιϕκλμνοπθρστυϖωξψζΑΒΧΔΕΦΓΗΙϑΚΛΜΝΟΠΘΡΣΤΥςΩΞΨΖ∀∃∋≅∴⊥‾∼ϒ′≤⁄∞ƒ↔←↑→↓°±″≥×∝∂•÷≠≡≈…⊗⊕∅∩∪⊃⊇⊄⊂⊆∈∉∠∇®©™∏√⋅¬∧∨⇔⇐⇑⇒⇓◊〈〉∑';
const SYMBOL = new Map(Array.from(SYMBOL_FROM).map((c, i) => [c, Array.from(SYMBOL_TO)[i]]));

/** These two sets are rarer; only their usual bullets and ticks are told apart. */
const WINGDINGS_2: Record<string, string> = { P: '✓', R: '☑', O: '✗', '\u0096': '•', '¡': '■', '¢': '■', '£': '□', '¤': '▣' };

/**
 * Symbol fonts put pictures behind ordinary letters. Give back the character that was meant.
 * `symbols` is the font for characters kept in the private range; it says nothing about plain letters.
 */
function plainSymbol(text: string, font: string | undefined, symbols = font): string {
  return Array.from(text, (c) => {
    const code = c.charCodeAt(0);
    const hidden = code >= 0xf020 && code <= 0xf0ff;
    const face = (hidden ? symbols : font) ?? '';
    const dings = /wingdings|webdings|zapf/i.test(face);
    const greek = /^symbol/i.test(face);
    if ((!hidden && !dings && !greek) || /\s/.test(c)) return c;
    const letter = hidden ? String.fromCharCode(code - 0xf000) : c;
    if (letter === ' ') return letter;
    if (/wingdings 3/i.test(face)) return '▶';
    if (/wingdings 2/i.test(face)) return WINGDINGS_2[letter] ?? '•';
    return (greek ? SYMBOL.get(letter) : WINGDINGS[letter]) ?? (greek ? letter : '•');
  }).join('');
}

export interface Word extends Piece {
  highlight?: string;
  strike?: boolean;
}

/** Where a text body gets its looks from, nearest first. */
export interface TextStyle {
  /** `lstStyle`-like elements holding `lvl1pPr` and so on. */
  lists: (Element | null)[];
  bodies: (Element | null)[];
  /** Set by a shape or table style; weaker than `lists[0]`, stronger than the rest. */
  color?: Color;
  bold?: boolean;
  /** Theme font key of a shape style, "major" or "minor". */
  fontRef?: string;
}

export interface PlacedLine {
  line: SetLine;
  x: number;
  top: number;
  baseline: number;
  height: number;
  /** Carries on the sentence of the line before it. */
  joins: boolean;
  bullet?: Piece & { x: number };
}

export interface TextBlock {
  lines: PlacedLine[];
  height: number;
  /** Widest line, for boxes that do not wrap. */
  width: number;
}

const num = (v: string | null | undefined) => (v === null || v === undefined || v === '' ? undefined : Number(v));

/** Percentages are "90000" in most files and "90%" in strict ones. */
const percent = (v: string | null | undefined) => (v?.endsWith('%') ? parseFloat(v) / 100 : Number(v) / 100000);

export const attrOf = (els: (Element | null | undefined)[], name: string) => {
  for (const el of els) {
    const v = el?.getAttribute(name);
    if (v !== null && v !== undefined && v !== '') return v;
  }
  return undefined;
};
const childOf = (els: (Element | null | undefined)[], ...names: string[]) => {
  for (const el of els) {
    const found = kid(el, ...names);
    if (found) return found;
  }
  return null;
};

const roman = (n: number) => {
  let out = '';
  for (const [v, s] of [[100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']] as const)
    while (n >= v) {
      out += s;
      n -= v;
    }
  return out;
};
const chinese = (n: number) => {
  const d = '零一二三四五六七八九';
  const [tens, ones] = [Math.floor(n / 10), n % 10];
  return n < 10 ? d[n] : `${tens > 1 ? d[tens] : ''}十${ones ? d[ones] : ''}`;
};

function numbering(type: string, n: number): string {
  const letter = String.fromCharCode(97 + ((n - 1) % 26));
  const body = /^circleNum/.test(type) && n <= 20
    ? String.fromCharCode(0x2460 + n - 1)
    : /^ea1(Chs|Cht|JpnChs|JpnKor)/.test(type)
      ? chinese(n)
      : /^alphaUc/.test(type)
        ? letter.toUpperCase()
        : /^alphaLc/.test(type)
          ? letter
          : /^romanUc/.test(type)
            ? roman(n).toUpperCase()
            : /^romanLc/.test(type)
              ? roman(n)
              : String(n);
  if (/ParenBoth$/.test(type)) return `(${body})`;
  if (/ParenR$/.test(type)) return `${body})`;
  if (/(Period|DbPeriod)$/.test(type)) return `${body}.`;
  return body;
}

/**
 * Chinese fonts draw Latin quotes a full character wide, so when a Latin font is missing here,
 * another Latin font has to come before them.
 */
function latinFamily(name: string | undefined): string {
  const list = fontFamily(name);
  if (/[\u3400-\u9fff]|yahei|simsun|simhei|kaiti|dengxian|fangsong/i.test(name ?? '')) return list;
  return list.replace('"PingFang SC"', 'Arial, "PingFang SC"').replace(/"(Songti|Kaiti) SC"/, '"Times New Roman", $&');
}

/** Height of one line for a font of size 1. Yahei-like fonts are set looser than the rest. */
const lineHeight = (font: Font | undefined) => (font && /yahei|雅黑/i.test(font.family.split(',')[0]) ? 1.32 : 1.2);

/** Cut a paragraph where its writer asked for a new line. */
function atBreaks(words: Word[]): Word[][] {
  const out: Word[][] = [[]];
  for (const w of words)
    w.text.split('\n').forEach((text, i) => {
      if (i) out.push([]);
      out[out.length - 1].push({ ...w, text });
    });
  return out;
}

/** Some writers break lines by hand: then the line is full, and the sentence is not over. */
function isWrittenOver(before: SetLine, after: SetLine, room: number): boolean {
  const text = (line: SetLine) => line.pieces.map((q) => q.text).join('').trim();
  const [a, b] = [text(before), text(after)];
  return !!a && !!b && before.width + before.size * 1.5 > room && !/[。！？.!?;；:：]$/.test(a) && !/^[(（]?\d|^[-–—•*·]/.test(b);
}

export class TextSetter {
  constructor(
    private readonly theme: Theme,
    private readonly part: Part,
    private readonly measure: Measure
  ) {}

  /** Set a text body in lines no wider than `width`. */
  set(body: Element, style: TextStyle, width: number, zoom = 1, squeeze = 0): TextBlock {
    const lines: PlacedLine[] = [];
    const counters: { type: string; n: number }[] = [];
    let y = 0;
    let widest = 0;
    kids(body, 'p').forEach((p) => {
      const pPr = kid(p, 'pPr');
      const level = Number(pPr?.getAttribute('lvl') ?? 0);
      const levels = style.lists.map((list) => kid(list, `lvl${level + 1}pPr`) ?? kid(list, 'defPPr'));
      const props = [pPr, ...levels];
      const words = this.words(p, style, levels, zoom);
      const spare = this.look(kid(p, 'endParaRPr'), style, levels, zoom);
      const empty = !words.some((w) => w.text !== '');
      const first = words.find((w) => w.text.trim()) ?? spare;

      const marL = (num(attrOf(props, 'marL')) ?? 0) / EMU;
      const indent = (num(attrOf(props, 'indent')) ?? 0) / EMU;
      const marR = (num(attrOf(props, 'marR')) ?? 0) / EMU;

      const mark = childOf(props, 'buNone', 'buChar', 'buAutoNum', 'buBlip');
      counters.length = Math.min(counters.length, level + 1);
      let label = '';
      if (mark?.localName === 'buAutoNum' && !empty) {
        const type = mark.getAttribute('type') ?? 'arabicPeriod';
        const start = num(mark.getAttribute('startAt')) ?? 1;
        const before = counters[level];
        counters[level] = { type, n: before?.type === type ? before.n + 1 : start };
        label = numbering(type, counters[level].n);
      } else if (!empty) delete counters[level];
      let labelFont = first.font;
      if (mark?.localName === 'buChar' && !empty) {
        const face = childOf(props, 'buFont', 'buFontTx')?.getAttribute('typeface') ?? undefined;
        label = plainSymbol(mark.getAttribute('char') ?? '•', face);
        labelFont = { ...first.font, family: fontFamily(/dings|^symbol/i.test(face ?? '') ? undefined : this.theme.font(face)), italic: false };
      } else if (mark?.localName === 'buBlip' && !empty) label = '•';

      let bullet: PlacedLine['bullet'];
      let lead = indent;
      if (label) {
        const size = childOf(props, 'buSzPct', 'buSzPts', 'buSzTx');
        const value = size?.getAttribute('val');
        const fontSize = size?.localName === 'buSzPct' ? first.font.size * percent(value) : size?.localName === 'buSzPts' ? (Number(value) / 100) * zoom : first.font.size;
        const own = childOf(props, 'buClr', 'buClrTx');
        const color = own?.localName === 'buClr' ? this.theme.color(own) : undefined;
        const font = { ...labelFont, size: fontSize };
        bullet = { text: label, font, color: color ? css(color) : first.color, x: marL + indent };
        const end = indent + this.measure(label, font);
        lead = Math.max(0, end);
      }

      const room = Math.max(1, width - marL - marR);
      this.tabs(words, props, marL, lead);
      const set = empty
        ? [{ line: { pieces: [], width: 0, size: 0 }, joins: false }]
        : atBreaks(words).flatMap((part, k) =>
            setLines(part, room, this.measure, k ? 0 : lead).map((line, i) => ({ line, joins: i > 0 }))
          );
      set.forEach((now, i) => {
        if (i && !now.joins) now.joins = isWrittenOver(set[i - 1].line, now.line, room);
      });

      const gap = (name: string, size: number) => {
        const el = childOf(props, name);
        const pct = kid(el, 'spcPct');
        if (pct) return percent(pct.getAttribute('val')) * size * 1.2;
        return ((num(kid(el, 'spcPts')?.getAttribute('val')) ?? 0) / 100) * zoom;
      };
      const spacing = childOf(props, 'lnSpc');
      const exact = num(kid(spacing, 'spcPts')?.getAttribute('val'));
      const pct = kid(spacing, 'spcPct') ? percent(kid(spacing, 'spcPct')?.getAttribute('val')) : 1;
      const algn = attrOf(props, 'algn');

      const firstSize = set[0].line.size || spare.font.size;
      if (lines.length) y += gap('spcBef', firstSize);
      set.forEach(({ line, joins }, i) => {
        const size = line.size || (empty ? spare : first).font.size;
        const big = line.pieces.length ? Math.max(...line.pieces.map((q) => q.font.size * lineHeight(q.font))) : size * lineHeight(first.font);
        const ratio = Math.max(0.5, pct - squeeze);
        const height = exact !== undefined ? (exact / 100) * zoom : big * ratio;
        const ascent = exact !== undefined ? height * 0.8 : big * 0.81 + big * (ratio - 1) * (i === 0 && ratio > 1 ? 0.5 : 0.65);
        const free = room - line.width;
        const x = marL + (algn === 'ctr' ? free / 2 : algn === 'r' ? free : 0);
        const shift = algn === 'ctr' || algn === 'r' ? x - marL : 0;
        lines.push({
          line, x, top: y, baseline: y + ascent, height, joins,
          bullet: i === 0 && bullet ? { ...bullet, x: bullet.x + shift } : undefined,
        });
        widest = Math.max(widest, marL + line.width + marR);
        y += height;
      });
      y += gap('spcAft', firstSize);
    });
    return { lines, height: y, width: widest };
  }

  /** The runs of one paragraph, cut where the script changes because each script has its own font. */
  private words(p: Element, style: TextStyle, levels: (Element | null)[], zoom: number): Word[] {
    const out: Word[] = [];
    for (const r of kids(p)) {
      if (r.localName === 'pPr' || r.localName === 'endParaRPr') continue;
      const look = this.look(kid(r, 'rPr'), style, levels, zoom);
      if (r.localName === 'br') {
        out.push({ ...look, text: '\n' });
        continue;
      }
      let text = r.localName === 'r' || r.localName === 'fld' ? (kid(r, 't')?.textContent ?? '') : '';
      if (r.localName === 'm') text = Array.from(r.getElementsByTagName('*')).filter((t) => t.localName === 't').map((t) => t.textContent ?? '').join('');
      text = plainSymbol(text.replace(/_x000B_|\v/g, '\n').replace(/\r/g, ''), look.latin, look.symbol ?? look.latin);
      if (look.caps) text = text.toUpperCase();
      let chunk = '';
      let wide: boolean | undefined;
      const flush = () => {
        if (chunk) out.push({ ...look, text: chunk, font: wide ? look.eaFont : look.font });
        chunk = '';
      };
      const chars = Array.from(text);
      chars.forEach((c, i) => {
        const kind = CJK.test(c) ? true : SHARED.test(c) || /\s/.test(c) ? (wide ?? (chars[i + 1] ? CJK.test(chars[i + 1]) : false)) : false;
        if (kind !== wide) flush();
        wide = kind;
        chunk += c;
      });
      flush();
    }
    return out;
  }

  private look(rPr: Element | null, style: TextStyle, levels: (Element | null)[], zoom: number) {
    const defaults = levels.map((l) => kid(l, 'defRPr'));
    const all = [rPr, ...defaults];
    const colorOf = (els: (Element | null)[]) => {
      for (const el of els) {
        const fill = this.theme.fill(kid(el, 'solidFill', 'gradFill', 'pattFill', 'noFill'), this.part);
        if (fill?.kind === 'solid') return fill.color;
        if (fill?.kind === 'gradient') return fill.stops.reduce((a, b) => (Math.abs(b[0] - 0.5) < Math.abs(a[0] - 0.5) ? b : a))[1];
        if (fill?.kind === 'none') return { r: 0, g: 0, b: 0, a: 0 };
      }
      return undefined;
    };
    const near = all.slice(0, 2);
    const link = kid(rPr, 'hlinkClick');
    const color =
      (link && link.getAttribute('r:id') ? this.theme.named('hlink') : undefined) ??
      colorOf(near) ?? style.color ?? colorOf(all.slice(2)) ?? this.theme.named('tx1') ?? { r: 0, g: 0, b: 0, a: 1 };

    const refName = (script: string) => (style.fontRef ? `+${style.fontRef === 'major' ? 'mj' : 'mn'}-${script}` : null);
    const face = (tag: string, script: string) =>
      this.theme.font(childOf(near, tag)?.getAttribute('typeface') ?? refName(script) ?? childOf(all.slice(2), tag)?.getAttribute('typeface') ?? `+mn-${script}`);
    const latin = face('latin', 'lt');
    const ea = face('ea', 'ea') ?? latin;

    const base = percent(attrOf(all, 'baseline') ?? '0');
    const full = ((num(attrOf(all, 'sz')) ?? 1800) / 100) * zoom;
    const size = base ? full * 0.66 : full;
    const on = (v: string | undefined) => v === '1' || v === 'true';
    const bold = on(attrOf(near, 'b') ?? (style.bold === undefined ? attrOf(all.slice(2), 'b') : style.bold ? '1' : '0'));
    const italic = on(attrOf(all, 'i'));
    const u = attrOf(all, 'u');
    const mark = this.theme.color(kid(rPr, 'highlight'));
    return {
      font: { family: latinFamily(latin), size, bold, italic } as Font,
      eaFont: { family: fontFamily(ea), size, bold, italic } as Font,
      latin,
      symbol: kid(rPr, 'sym')?.getAttribute('typeface') ?? undefined,
      color: css(color),
      underline: (u !== undefined && u !== 'none') || !!link?.getAttribute('r:id'),
      strike: /Strike$/.test(attrOf(all, 'strike') ?? '') && attrOf(all, 'strike') !== 'noStrike',
      shift: base ? full * base : undefined,
      caps: attrOf(all, 'cap') === 'all',
      highlight: mark && css(mark),
      text: '',
    };
  }

  /** Swap tabs for enough spaces to reach the next stop. */
  private tabs(words: Word[], props: (Element | null)[], marL: number, lead: number) {
    if (!words.some((w) => w.text.includes('\t'))) return;
    const stops = kids(childOf(props, 'tabLst'), 'tab').map((t) => Number(t.getAttribute('pos')) / EMU);
    const step = (num(attrOf(props, 'defTabSz')) ?? 914400) / EMU || 72;
    let x = marL + lead;
    // Spaces rarely add up to the stop exactly; the rest is carried into the next gap.
    let drawn = x;
    for (const w of words) {
      w.text = w.text
        .split(/(\t|\n)/)
        .map((part) => {
          if (part === '\n') x = drawn = marL;
          else if (part === '\t') {
            const next = stops.find((s) => s > x + 1) ?? (Math.floor((x + 1) / step) + 1) * step;
            const blank = this.measure(' ', w.font) || 1;
            const n = Math.max(1, Math.round((next - drawn) / blank));
            x = next;
            drawn += n * blank;
            return ' '.repeat(n);
          } else {
            const width = this.measure(part, w.font);
            x += width;
            drawn += width;
          }
          return part;
        })
        .join('');
    }
  }
}

export function paintMarks(ctx: CanvasRenderingContext2D, line: SetLine, x: number, baseline: number) {
  for (const p of line.pieces as (SetLine['pieces'][number] & Word)[]) {
    if (p.highlight) {
      ctx.fillStyle = p.highlight;
      ctx.fillRect(x + p.x, baseline - p.font.size * 0.92, p.width, p.font.size * 1.18);
    }
    if (p.strike) {
      ctx.fillStyle = p.color;
      ctx.fillRect(x + p.x, baseline - p.font.size * 0.32, p.width, Math.max(0.5, p.font.size * 0.05));
    }
  }
}

export const isWide = (c: string) => CJK.test(c);
