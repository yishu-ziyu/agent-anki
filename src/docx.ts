import type { DocPage, LectureDoc } from './lectureDoc.js';
import { glyphWidth, readPage, type PageText, type TextRun } from './lectureText.js';
import { fontFamily, measureWith, openOffice, paintLine, setLines, type Font, type OfficeFile, type Piece, type SetLine } from './office.js';
import { drawing, noteBox, oldDrawing, type Drawing } from './docxDraw.js';
import { mathMaker, shiftOps, textOp, type MathBox, type Op } from './docxMath.js';
import { attr, find, isOn, kid, kids, merge, num, plainSymbol, Styles, twips, val, writeNumber, type ParaStyle, type Props, type TableLook } from './docxStyle.js';
import { readWmf } from './wmf.js';

/** A font together with the marks that belong to it. One object per look, so equal looks compare equal. */
interface Look extends Font {
  color: string;
  underline: boolean;
  strike: boolean;
  back?: string;
  shift: number;
  /** Natural line height divided by the font size. */
  tall: number;
  /** Set on a stand-in character: a picture, formula or tab sitting in the text. */
  thing?: MathBox & { tab?: boolean };
  notes?: Slab[];
}

/** One line, table row or picture: the smallest thing that moves to the next page as a whole. */
interface Slab {
  h: number;
  ops: Op[];
  before: number;
  after: number;
  /** Stay on the same page as the next one. */
  keep?: boolean;
  start?: 'page' | 'column';
  /** An empty line that only ends a section. Dropped when it would need a page of its own. */
  spare?: boolean;
  /** Border above a table row, painted only when the row opens a page. */
  lid?: Op[];
  notes?: Slab[];
  split?(room: number): [Slab, Slab] | null;
}

interface Field {
  code: string;
  shown: boolean;
  /** The stored result is replaced by a computed one. */
  mute: boolean;
}

/** Where a story (body, header, cell, note) gets its pictures and settings from. */
interface Story {
  links: Map<string, string>;
  table?: TableLook;
  fields: Field[];
  maxH: number;
  inBody?: boolean;
  inCell?: boolean;
  page?: string;
  pages?: string;
  /** Text of the mark in front of a footnote. */
  mark?: string;
  dark?: boolean;
}

interface Section {
  type: string;
  w: number;
  h: number;
  top: number;
  bottom: number;
  left: number;
  right: number;
  header: number;
  footer: number;
  columns: { x: number; w: number }[];
  grid: number;
  first: boolean;
  start?: number;
  format?: string;
  parts: Map<string, string>;
}

interface Page {
  section: Section;
  label: number;
  /** First page of its section. */
  first: boolean;
  ops: Op[];
  under: Op[];
  notes: Slab[];
  notesH: number;
  floats: { x: number; y: number; w: number; h: number; wrap: 'side' | 'block' }[];
  top: number;
  bottom: number;
}

const STAND_IN = '\ufffc';
const EAST = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/;
const HAN_START = /^[\u3400-\u9fff]/;
const HAN_END = /[\u3400-\u9fff]$/;
const EITHER = /[“”‘’…—·×①-⑳Ⅰ-ⅿ→←↑↓■□●○◆◇★☆△▲℃‰]/;
const HIGHLIGHT: Record<string, string> = {
  yellow: '#ffff00', green: '#00ff00', cyan: '#00ffff', magenta: '#ff00ff', blue: '#0000ff', red: '#ff0000', darkBlue: '#000080',
  darkCyan: '#008080', darkGreen: '#008000', darkMagenta: '#800080', darkRed: '#800000', darkYellow: '#808000', darkGray: '#808080', lightGray: '#c0c0c0', black: '#000000', white: '#ffffff',
};

const lineFactor = (font: string) =>
  /yahei|雅黑/i.test(font) ? 1.6
  : /等线|dengxian/i.test(font) ? 1.33
  : /[\u4e00-\u9fff]|simsun|simhei|kaiti|fangsong|song|noto.*cjk/i.test(font) ? 1.3
  : /calibri/i.test(font) ? 1.22
  : /segoe/i.test(font) ? 1.33
  : 1.15;

const colorOf = (hex: string | undefined) => (hex && /^[\da-f]{6}$/i.test(hex) ? `#${hex}` : undefined);
const isDark = (hex: string | undefined) => !!hex && [1, 3, 5].reduce((s, i) => s + parseInt(hex.slice(i, i + 2), 16), 0) < 250;

/** Copy paint that is shown more than once, since shifting changes it in place. */
const copyOps = (ops: Op[]) => ops.map((op) => ({ ...op }));

function stack(slabs: Slab[], keepEnds = true): { h: number; at: number[] } {
  let y = 0;
  const at = slabs.map((s, i) => {
    y += i ? Math.max(slabs[i - 1].after, s.before) : keepEnds ? s.before : 0;
    const top = y;
    y += s.h;
    return top;
  });
  return { h: y + (keepEnds ? (slabs[slabs.length - 1]?.after ?? 0) : 0), at };
}

class Layout {
  private styles: Styles;
  private looks = new Map<string, Look>();
  private widths = new Map<Font, Map<string, number>>();
  private measureText;
  private measure = (text: string, font: Font): number => {
    const thing = (font as Look).thing;
    if (thing) return thing.w;
    let known = this.widths.get(font);
    if (!known) this.widths.set(font, (known = new Map()));
    let w = known.get(text);
    if (w === undefined) known.set(text, (w = this.measureText(text, font)));
    return w;
  };
  private grid = 0;
  private gridInTables = false;
  private evenOdd = false;
  private tabStep = 36;
  private oldTables = false;
  private paras = 0;
  private noteCount = 0;
  private endNotes: Slab[] = [];
  private noteParts = new Map<string, { story: Omit<Story, 'fields'>; items: Map<string, Element> }>();
  private heads = new Map<string, { h: number }>();
  private hanging: Drawing[] = [];

  pages: Page[] = [];
  private y = 0;
  private col = 0;
  private colTop = 0;
  private colBottom = 0;
  private last: Slab | null = null;
  private waiting: Slab[] = [];

  constructor(private file: OfficeFile, private root: string) {
    const ctx = document.createElement('canvas').getContext('2d');
    if (!ctx) throw new Error('这台电脑画不出文字。');
    this.measureText = measureWith(ctx);
    this.styles = new Styles(file);
    try {
      const settings = file.xml('word/settings.xml').documentElement;
      this.tabStep = twips(val(kid(settings, 'defaultTabStop')), 36) || 36;
      this.gridInTables = kid(settings, 'compat', 'adjustLineHeightInTable') !== undefined;
      this.evenOdd = kid(settings, 'evenAndOddHeaders') !== undefined;
      const mode = kids(kid(settings, 'compat'), 'compatSetting').find((c) => attr(c, 'name') === 'compatibilityMode');
      this.oldTables = num(val(mode), 12) < 15;
    } catch {
      // Settings are optional.
    }
    for (const kind of ['footnote', 'endnote']) {
      const path = `word/${kind}s.xml`;
      if (!file.has(path)) continue;
      try {
        const items = new Map(kids(file.xml(path).documentElement, kind).map((n) => [attr(n, 'id') ?? '', n]));
        this.noteParts.set(kind, { story: { links: file.links(path), maxH: 300 }, items });
      } catch {
        // Notes that cannot be read leave the text itself readable.
      }
    }
  }

  // ---- text ----

  private look(props: Props, east: boolean, story: Story): Look {
    const size0 = num(props['sz.val'], 20) / 2 || 10;
    const name = (east ? props['rFonts.eastAsia'] : (props['rFonts.ascii'] ?? props['rFonts.hAnsi'])) ?? (east ? '宋体' : 'Times New Roman');
    const raised = props['vertAlign.val'];
    const script = raised === 'superscript' || raised === 'subscript';
    const shade = colorOf(props['shd.fill']);
    const back = HIGHLIGHT[props['highlight.val'] ?? ''] ?? shade;
    const look: Look = {
      family: fontFamily(name),
      size: script ? size0 * 0.65 : size0,
      bold: isOn(props['b.val']),
      italic: isOn(props['i.val']),
      color: colorOf(props['color.val']) ?? ((back ? isDark(back) : story.dark) ? '#ffffff' : '#000000'),
      underline: isOn(props['u.val']),
      strike: isOn(props['strike.val']) || isOn(props['dstrike.val']),
      back,
      shift: (raised === 'superscript' ? size0 * 0.34 : raised === 'subscript' ? -size0 * 0.14 : 0) + num(props['position.val']) / 2,
      tall: lineFactor(name),
    };
    const key = JSON.stringify(look);
    const known = this.looks.get(key);
    if (known) return known;
    this.looks.set(key, look);
    return look;
  }

  private piece(text: string, look: Look): Piece {
    return { text, font: look, color: look.color, underline: look.underline || undefined, shift: look.shift || undefined };
  }

  private styled(text: string, props: Props, story: Story): Piece[] {
    if (isOn(props['caps.val']) || isOn(props['smallCaps.val'])) text = text.toUpperCase();
    const out: { text: string; east: boolean }[] = [];
    const chars = Array.from(text);
    chars.forEach((c, i) => {
      const last = out[out.length - 1];
      const near = () => EAST.test(chars[i - 1] ?? '') || EAST.test(chars[i + 1] ?? '');
      const east = c === ' ' && last ? last.east : EAST.test(c) || (EITHER.test(c) && (props['rFonts.hint'] === 'eastAsia' || near()));
      if (last && last.east === east) last.text += c;
      else out.push({ text: c, east });
    });
    return out.map((o) => this.piece(o.text, this.look(props, o.east, story)));
  }

  private thing(box: MathBox & { tab?: boolean }, base: Look): Piece {
    return this.piece(STAND_IN, { ...base, underline: !!box.tab && base.underline, strike: false, back: undefined, notes: undefined, thing: box });
  }

  private pictureThing(d: Drawing, base: Look, story: Story, width: number): Piece {
    const shrink = Math.min(1, width / d.w, (story.maxH - 4) / d.h);
    if (shrink < 1) this.scaleOps(d, shrink);
    return this.thing({ w: d.w, asc: d.h, desc: 0, ops: shiftOps(d.ops, 0, -d.h) }, base);
  }

  private scaleOps(d: Drawing, by: number) {
    d.w *= by;
    d.h *= by;
    for (const op of d.ops) {
      op.x *= by;
      op.y *= by;
      if (op.k === 'image' || op.k === 'rect') {
        op.w *= by;
        op.h *= by;
      } else if (op.k === 'path') op.points = op.points.map(([x, y]) => [x * by, y * by]);
      else if (op.k === 'text')
        op.line = {
          size: op.line.size * by,
          width: op.line.width * by,
          pieces: op.line.pieces.map((p) => ({ ...p, x: p.x * by, width: p.width * by, shift: (p.shift ?? 0) * by, font: { ...p.font, size: p.font.size * by } })),
        };
    }
  }

  private drawContext(story: Story) {
    return {
      styles: this.styles,
      links: story.links,
      vector: (path: string, w: number, h: number) => {
        try {
          return /\.wmf$/i.test(path) ? readWmf(this.file.bytes(path), w, h, this.measure) : null;
        } catch {
          return null;
        }
      },
      story: (content: Element, width: number) => {
        const slabs = this.blocks(kids(content), width, { ...story, table: undefined, fields: [], inBody: false, inCell: true });
        const { h, at } = stack(slabs);
        return { h, ops: slabs.flatMap((s, i) => shiftOps(s.ops, 0, at[i])) };
      },
    };
  }

  private note(kind: 'footnote' | 'endnote', el: Element, props: Props, width: number, story: Story): Piece[] {
    const part = this.noteParts.get(kind);
    const item = part?.items.get(attr(el, 'id') ?? '');
    if (!part || !item) return [];
    const mark = String(++this.noteCount);
    const slabs = this.blocks(kids(item), width, { ...part.story, fields: [], mark });
    const look = { ...this.look({ ...props, 'vertAlign.val': 'superscript' }, false, story) };
    if (kind === 'footnote') look.notes = slabs;
    else this.endNotes.push(...slabs);
    return [this.piece(mark, look)];
  }

  private fieldText(code: string, story: Story): string | null {
    const name = /^\s*(\w+)/.exec(code)?.[1]?.toUpperCase();
    if (name === 'PAGE') return story.page ?? null;
    if (name === 'NUMPAGES' || name === 'SECTIONPAGES') return story.pages ?? null;
    if (name !== 'EQ') return null;
    const circled = /\\o\s*\\ac\s*\(\s*[○◯]\s*,\s*(\d+)\s*\)/i.exec(code);
    if (circled) return writeNumber(Number(circled[1]), 'decimalEnclosedCircle');
    return code
      .replace(/^\s*EQ\s*/i, '')
      .replace(/\\f\s*\(([^(),]*),([^(),]*)\)/gi, '($1)/($2)')
      .replace(/\\r\s*\(([^(),]*)\)/gi, '√($1)')
      .replace(/\\\w+/g, '')
      .trim();
  }

  /** Everything inside a paragraph as styled text. `\n` ends a line, `\f` a page and `\v` a column. */
  private inline(el: Element, base: Props, story: Story, width: number): Piece[] {
    const out: Piece[] = [];
    const fields = story.fields;
    const hidden = () => fields.some((f) => !f.shown || f.mute);
    const visit = (parent: Element, style: Props) => {
      for (const c of kids(parent)) {
        try {
          one(c, style);
        } catch {
          out.push(...this.styled(c.textContent ?? '', base, story));
        }
      }
    };
    const one = (c: Element, style: Props): void => {
      switch (c.localName) {
        case 'r': {
          const rPr = kid(c, 'rPr');
          const own = this.styles.flat(rPr);
          const props = merge(style, this.styles.runStyle(val(kid(rPr, 'rStyle'))), own);
          if (isOn(props['vanish.val'])) return;
          for (const part of kids(c)) content(part, props);
          return;
        }
        case 'del': case 'moveFrom': case 'pPr': case 'rPr': case 'sdtPr': case 'sdtEndPr': case 'proofErr': case 'bookmarkStart': case 'bookmarkEnd':
          return;
        case 'fldSimple': {
          const text = this.fieldText(attr(c, 'instr') ?? '', story);
          if (text === null) return visit(c, style);
          const run = find(c, 'r');
          out.push(...this.styled(text, merge(style, this.styles.flat(kid(run, 'rPr'))), story));
          return;
        }
        case 'oMath':
          return formula(c, style, false);
        case 'oMathPara':
          kids(c, 'oMath').forEach((m, i) => {
            if (i) out.push(this.piece('\n', this.look(style, true, story)));
            formula(m, style, true);
          });
          return;
        case 'AlternateContent':
          return void kids(kid(c, 'Choice') ?? kid(c, 'Fallback')).forEach((k) => one(k, style));
        case 'drawing': case 'pict': case 'object':
          return content(c, style);
        default:
          visit(c, style);
      }
    };
    const formula = (m: Element, style: Props, big: boolean) => {
      if (hidden()) return;
      const look = this.look(style, true, story);
      const make = mathMaker(this.measure, look.color);
      for (const box of make(m, look.size, big)) if (box.w > 0) out.push(this.thing(box, look));
    };
    const draw = (d: Drawing | undefined, props: Props) => {
      if (!d || !d.w || !d.h) return;
      if (d.float && !story.inCell) this.hanging.push(d);
      else out.push(this.pictureThing({ ...d, w: Math.min(d.w, 9999) }, this.look(props, false, story), story, width));
    };
    const content = (c: Element, props: Props): void => {
      if (c.localName === 'fldChar') {
        const kind = attr(c, 'fldCharType');
        const top = fields[fields.length - 1];
        if (kind === 'begin') fields.push({ code: '', shown: false, mute: false });
        else if (kind === 'separate' && top) {
          top.shown = true;
          const text = /^\s*EQ/i.test(top.code) ? null : this.fieldText(top.code, story);
          if (text !== null && !fields.slice(0, -1).some((f) => !f.shown)) {
            out.push(...this.styled(text, props, story));
            top.mute = true;
          }
        } else if (kind === 'end') {
          fields.pop();
          const text = top && !top.shown && !hidden() ? this.fieldText(top.code, story) : null;
          if (text) out.push(...this.styled(text, props, story));
        }
        return;
      }
      if (c.localName === 'instrText') {
        const top = fields[fields.length - 1];
        if (top) top.code += c.textContent ?? '';
        return;
      }
      if (hidden()) return;
      const add = (text: string) => out.push(...this.styled(text, props, story));
      switch (c.localName) {
        case 't':
          return void add(plainSymbol((c.textContent ?? '').replace(/[\n\r\t]+/g, ' '), props['rFonts.ascii']));
        case 'sym':
          return void add(plainSymbol(String.fromCharCode(parseInt(attr(c, 'char') ?? '20', 16)), attr(c, 'font')));
        case 'tab': case 'ptab':
          return void out.push(this.thing({ w: 0, asc: 0, desc: 0, ops: [], tab: true }, this.look(props, false, story)));
        case 'br': case 'cr': {
          const kind = attr(c, 'type');
          return void out.push(this.piece(kind === 'page' ? '\f' : kind === 'column' ? '\v' : '\n', this.look(props, false, story)));
        }
        case 'noBreakHyphen':
          return void add('\u2011');
        case 'footnoteReference': case 'endnoteReference':
          return void out.push(...this.note(c.localName === 'footnoteReference' ? 'footnote' : 'endnote', c, props, width, story));
        case 'footnoteRef': case 'endnoteRef':
          return void add(story.mark ?? '');
        case 'drawing':
          return draw(drawing(c, this.drawContext(story)), props);
        case 'pict': case 'object':
          return draw(oldDrawing(c, this.drawContext(story)), props);
        case 'AlternateContent':
          return void kids(kid(c, 'Choice') ?? kid(c, 'Fallback')).forEach((k) => content(k, props));
        case 'ruby':
          return visit(kid(c, 'rubyBase')!, props);
        case 'rPr': case 'delText': case 'lastRenderedPageBreak': case 'softHyphen': case 'annotationRef':
          return;
        default:
          if (c.localName === 'oMath') formula(c, props, false);
      }
    };
    visit(el, base);
    const joined: Piece[] = [];
    for (const p of out) {
      const last = joined[joined.length - 1];
      // Word leaves a thin gap between Chinese and Latin text.
      const gap = last && (HAN_END.test(last.text) ? /^[A-Za-z\d]/.test(p.text) : /[A-Za-z\d]$/.test(last.text) && HAN_START.test(p.text));
      if (gap) joined.push(this.thing({ w: p.font.size * 0.2, asc: 0, desc: 0, ops: [] }, p.font as Look));
      if (last && !gap && last.font === p.font && !/[\n\f\v]/.test(last.text + p.text)) last.text += p.text;
      else joined.push({ ...p });
    }
    return joined;
  }

  // ---- paragraphs ----

  /** Give every tab its width. Text after a wrapped line is only followed roughly. */
  private setTabs(pieces: Piece[], stops: { at: number; kind: string; leader: string }[], indent: number, left: number, width: number) {
    let x = indent;
    pieces.forEach((p, i) => {
      const look = p.font as Look;
      if (!look.thing?.tab) {
        x += this.measure(p.text, p.font);
        if (x > width) x %= width;
        return;
      }
      const at = x + left;
      const stop = stops.find((s) => s.at > at + 0.5) ?? { at: (Math.floor((at + 0.5) / this.tabStep) + 1) * this.tabStep, kind: 'left', leader: '' };
      let w = Math.min(stop.at - at, width - x);
      if (/right|center|end/.test(stop.kind)) {
        let after = 0;
        for (let k = i + 1; k < pieces.length && !(pieces[k].font as Look).thing?.tab; k++) after += this.measure(pieces[k].text, pieces[k].font);
        w -= stop.kind === 'center' ? after / 2 : after;
      }
      look.thing.w = Math.max(1, w);
      if (/dot|middleDot/i.test(stop.leader))
        for (let d = 3; d < w - 3; d += 3.5) look.thing.ops.push({ k: 'rect', x: d, y: -0.8, w: 0.8, h: 0.8, color: look.color });
      else if (/underscore|hyphen/i.test(stop.leader)) look.thing.ops.push({ k: 'rect', x: 1, y: 0, w: Math.max(0, w - 2), h: 0.5, color: look.color });
      else if (look.underline) look.thing.ops.push({ k: 'rect', x: 0, y: look.size * 0.12, w, h: 0.5, color: look.color });
      x += look.thing.w;
    });
  }

  /** Stretch a line to the full width, opening it at spaces and between Chinese characters. */
  private justify(line: SetLine, width: number, always: boolean): SetLine {
    const spare = width - line.width;
    if (spare <= 0.1 || (!always && spare > width * 0.3)) return line;
    const parts = line.pieces.flatMap((p) =>
      (p.font as Look).thing
        ? [{ ...p, grow: false }]
        : (p.text.match(/\s+|[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]|[^\s\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]+/g) ?? []).map((text) => ({
            ...p,
            text,
            width: this.measure(text, p.font),
            grow: !text.trim() || EAST.test(text),
          }))
    );
    if (parts.length) parts[parts.length - 1].grow = false;
    const gaps = parts.filter((p) => p.grow).length;
    if (!gaps || (!always && spare / gaps > line.size)) return line;
    let x = line.pieces[0].x;
    const natural = parts.reduce((s, p) => s + p.width, x);
    const add = (width - natural) / gaps;
    const pieces = parts.map(({ grow, ...p }) => {
      const w = p.width + (grow ? add : 0);
      const set = { ...p, x, width: w };
      x += w;
      return set;
    });
    return { ...line, pieces, width };
  }

  private lineHeight(natural: number, p: Props, story: Story, solid = 0): number {
    const line = num(p['spacing.line'], 240);
    const rule = p['spacing.lineRule'] ?? 'auto';
    const snap = this.grid && p['snapToGrid.val'] !== '0' && (!story.inCell || this.gridInTables) ? this.grid : 0;
    const full = Math.max(natural, solid);
    if (rule === 'exact') return Math.max(line / 20, solid);
    const fitted = snap ? Math.ceil((full - 0.3) / snap) * snap : full;
    if (rule === 'atLeast') return Math.max(line / 20, fitted);
    return solid > natural ? Math.max(fitted, solid + 1) : (fitted * line) / 240;
  }

  /** Lay out one paragraph, `width` wide, one slab per line. */
  private para(el: Element, width: number, story: Story, sides?: { left: number; right: number }): Slab[] {
    const pPr = kid(el, 'pPr');
    const set = this.styles.para(pPr, story.table);
    const { p, r } = set;
    const markProps = merge(r, this.styles.flat(kid(pPr, 'rPr')));
    const pieces = this.inline(el, r, story, width);
    const usable = (piece: Piece | undefined) => piece && !(piece.font as Look).thing;
    const em = (pieces.find(usable)?.font.size ?? num(markProps['sz.val'], 20) / 2) || 10;
    const indentOf = (names: string[]) => {
      for (const n of names) {
        const chars = num(p[`ind.${n}Chars`]);
        if (chars) return (chars * em) / 100;
      }
      for (const n of names) if (p[`ind.${n}`] !== undefined) return twips(p[`ind.${n}`]);
      return 0;
    };
    const first = indentOf(['firstLine']) - indentOf(['hanging']);
    const left = indentOf(['start', 'left']) + (sides?.left ?? 0);
    const right = indentOf(['end', 'right']) + (sides?.right ?? 0);
    const room = Math.max(24, width - left - right);

    const tabs = new Map<number, { at: number; kind: string; leader: string }>();
    for (const t of (p.tabs ?? '').split(' ').filter(Boolean)) {
      const [at, kind, leader] = t.split(':');
      if (kind === 'clear') tabs.delete(twips(at));
      else if (kind !== 'bar') tabs.set(twips(at), { at: twips(at), kind, leader });
    }
    if (first < 0) tabs.set(left, { at: left, kind: 'left', leader: '' });
    const stops = [...tabs.values()].sort((a, b) => a.at - b.at);

    if (set.label && isOn(set.label.r['vanish.val'] ?? '0') === false) this.addLabel(set, pieces, story);

    const alone = kids(el).filter((c) => !/^(pPr|bookmark|proofErr)/.test(c.localName));
    const display = alone.length > 0 && alone.every((c) => c.localName === 'oMathPara');
    const jc = display ? (val(kid(alone[0], 'oMathParaPr', 'jc')) ?? 'center').replace('centerGroup', 'center') : (p['jc.val'] ?? 'left');
    const slabs: Slab[] = [];
    let start: Slab['start'] = isOn(p['pageBreakBefore.val']) ? 'page' : undefined;
    let part: Piece[] = [];
    const flush = (end: '' | '\n' | '\f' | '\v') => {
      const top = slabs.length === 0;
      const reading = { id: ++this.paras };
      const indent = top ? first : 0;
      this.setTabs(part, stops, indent, left, room);
      const lines = part.length ? setLines(part, room, this.measure, indent) : [{ pieces: [], width: 0, size: 0 }];
      lines.forEach((line, i) => {
        const lastLine = i === lines.length - 1;
        const spread = (jc === 'both' && !lastLine) || jc === 'distribute';
        const slab = this.lineSlab(spread ? this.justify(line, room, jc === 'distribute') : line, { p, jc, left, room, reading, story, mark: markProps });
        if (start) slab.start = start;
        start = undefined;
        slabs.push(slab);
      });
      part = [];
      if (end === '\f') start = 'page';
      if (end === '\v') start = 'column';
    };
    for (const piece of pieces) {
      if (/^[\n\f\v]$/.test(piece.text)) flush(piece.text as '\n');
      else part.push(piece);
    }
    if (part.length || !slabs.length || pieces[pieces.length - 1].text === '\n') flush('');
    else if (start) slabs[slabs.length - 1].after = -1;

    this.decorate(slabs, p, left, room);
    const spaceOf = (side: 'before' | 'after') => {
      if (isOn(p[`spacing.${side}Autospacing`])) return 14;
      const lines = num(p[`spacing.${side}Lines`]);
      return lines ? (lines / 100) * (this.grid || 12) : twips(p[`spacing.${side}`]);
    };
    const ends = slabs[slabs.length - 1];
    if (ends.after === -1) ends.keep = undefined;
    slabs[0].before = spaceOf('before');
    const breakAfter = ends.after === -1;
    ends.after = spaceOf('after');
    if (isOn(p['keepNext.val'])) ends.keep = true;
    if (isOn(p['keepLines.val'])) slabs.slice(0, -1).forEach((s) => (s.keep = true));
    else if (isOn(p['widowControl.val'] ?? '1') && slabs.length > 1) {
      slabs[0].keep = true;
      slabs[slabs.length - 2].keep = true;
    }
    if (breakAfter) slabs.push({ h: 0, ops: [], before: 0, after: 0, start });
    return slabs;
  }

  private addLabel(set: ParaStyle, pieces: Piece[], story: Story) {
    const { text, suffix, r } = set.label!;
    const solid = /^[●■◆]$/.test(text) ? { ...r, 'sz.val': String(num(r['sz.val'], 20) * 0.7) } : r;
    const head = this.styled(text, solid, story);
    const look = this.look(r, false, story);
    if (text && suffix === 'tab') head.push(this.thing({ w: 0, asc: 0, desc: 0, ops: [], tab: true }, look));
    else if (text && suffix === 'space') head.push(this.piece(' ', look));
    pieces.unshift(...head);
  }

  private lineSlab(line: SetLine, o: { p: Props; jc: string; left: number; room: number; reading: { id: number }; story: Story; mark: Props }): Slab {
    let natural = 0;
    let asc = 0;
    let desc = 0;
    let solid = 0;
    let size = 0;
    for (const piece of line.pieces) {
      const look = piece.font as Look;
      if (look.thing) {
        asc = Math.max(asc, look.thing.asc);
        desc = Math.max(desc, look.thing.desc);
        if (!look.thing.tab) continue;
      }
      const full = look.shift && look.size ? look.size + Math.abs(look.shift) * 0.4 : look.size;
      natural = Math.max(natural, full * look.tall);
      size = Math.max(size, look.size);
    }
    if (!natural) {
      const look = this.look(o.mark, !line.pieces.length, o.story);
      if (!line.pieces.length) {
        natural = look.size * look.tall;
        size = look.size;
      }
    }
    const textAsc = natural ? (natural - size) / 2 + size * 0.86 : 0;
    const textDesc = natural - textAsc;
    if (asc > textAsc || desc > textDesc + 0.5) solid = Math.max(asc, textAsc) + Math.max(desc, textDesc);
    const h = this.lineHeight(natural, o.p, o.story, solid);
    const exact = o.p['spacing.lineRule'] === 'exact';
    const own = solid || natural;
    const single = exact || solid ? h : Math.min(h, this.lineHeight(natural, { ...o.p, 'spacing.line': '240', 'spacing.lineRule': 'auto' }, o.story));
    const base = (single - own) / 2 + Math.max(asc, textAsc);

    const over = o.room - line.width;
    const x = o.left + (o.jc === 'center' ? over / 2 : /^(right|end)$/.test(o.jc) ? over : 0);
    const ops: Op[] = [];
    const notes: Slab[] = [];
    let run: SetLine | null = null;
    for (const piece of line.pieces) {
      const look = piece.font as Look;
      if (look.notes) notes.push(...look.notes);
      if (look.thing) {
        // A wide tab puts things side by side, such as the choices of a question.
        if (look.thing.tab && look.thing.w > look.size * 1.5) {
          o.reading.id = ++this.paras;
          run = null;
        }
        if (!look.thing.ops.length) continue;
        run = null;
        for (const op of shiftOps(look.thing.ops, x + piece.x, base)) {
          if (op.k === 'text') op.para ??= o.reading.id;
          ops.push(op);
        }
        continue;
      }
      const y = base - look.shift;
      if (look.back) {
        run = null;
        ops.push({ k: 'rect', x: x + piece.x, y: y - look.size * 0.95, w: piece.width, h: look.size * 1.2, color: look.back });
      }
      if (!run) {
        run = { pieces: [], width: line.width, size: line.size };
        ops.push({ k: 'text', line: run, x, y: base, para: o.reading.id });
      }
      run.pieces.push(piece);
      if (look.strike) ops.push({ k: 'rect', x: x + piece.x, y: y - look.size * 0.32, w: piece.width, h: Math.max(0.5, look.size * 0.05), color: look.color });
      if (look.back || look.strike) run = null;
    }
    return { h, ops, before: 0, after: 0, notes: notes.length ? notes : undefined };
  }

  /** Paragraph borders and shading. */
  private decorate(slabs: Slab[], p: Props, left: number, room: number) {
    const fill = colorOf(p['shd.fill']);
    const edge = (side: string) => {
      const kind = p[`pBdr.${side}.val`];
      if (!kind || kind === 'none' || kind === 'nil') return null;
      return { w: Math.max(0.5, num(p[`pBdr.${side}.sz`], 4) / 8), gap: num(p[`pBdr.${side}.space`]), color: colorOf(p[`pBdr.${side}.color`]) ?? '#000000' };
    };
    const [t, b, l, r] = ['top', 'bottom', 'left', 'right'].map(edge);
    if (!fill && !t && !b && !l && !r) return;
    slabs.forEach((s, i) => {
      const x = left - (l?.gap ?? 0);
      const w = room + (l?.gap ?? 0) + (r?.gap ?? 0);
      const up = i === 0 && t ? t.gap + t.w : 0;
      const down = i === slabs.length - 1 && b ? b.gap + b.w : 0;
      shiftOps(s.ops, 0, up);
      s.h += up + down;
      const under: Op[] = [];
      if (fill) under.push({ k: 'rect', x, y: 0, w, h: s.h, color: fill });
      if (up) under.push({ k: 'rect', x, y: 0, w, h: t!.w, color: t!.color });
      if (down) under.push({ k: 'rect', x, y: s.h - b!.w, w, h: b!.w, color: b!.color });
      if (l) under.push({ k: 'rect', x, y: 0, w: l.w, h: s.h, color: l.color });
      if (r) under.push({ k: 'rect', x: x + w - r.w, y: 0, w: r.w, h: s.h, color: r.color });
      s.ops.unshift(...under);
    });
  }

  // ---- blocks ----

  private flatten(els: Element[]): Element[] {
    return els.flatMap((el) => {
      if (/^(sdt|sdtContent|customXml|ins|moveTo|AlternateContent|Choice|smartTag)$/.test(el.localName))
        return this.flatten(el.localName === 'AlternateContent' ? kids(el).slice(0, 1) : kids(el));
      return /^(p|tbl|oMathPara|oMath)$/.test(el.localName) ? [el] : [];
    });
  }

  private block(el: Element, width: number, story: Story, sides?: { left: number; right: number }): Slab[] {
    const mark = this.hanging.length;
    try {
      if (el.localName === 'tbl') return this.table(el, width, story);
      if (el.localName !== 'p') {
        const holder = el.ownerDocument.createElementNS(el.namespaceURI, 'p');
        holder.appendChild(el.cloneNode(true));
        return this.para(holder, width, story, sides);
      }
      return this.para(el, width, story, sides);
    } catch {
      this.hanging.length = mark;
      const text = kids(el).length ? (el.textContent ?? '') : '';
      const look = this.look({}, true, story);
      return setLines([this.piece(text, look)], width, this.measure).map((line) => ({
        h: 15.6, before: 0, after: 0, ops: [{ k: 'text', line, x: 0, y: 12, para: ++this.paras }],
      }));
    }
  }

  private sameStyle(prev: Element | undefined, el: Element): boolean {
    const id = (e: Element | undefined) => (e?.localName === 'p' ? (val(kid(e, 'pPr', 'pStyle')) ?? '') : null);
    return id(prev) !== null && id(prev) === id(el);
  }

  private contextual(el: Element): boolean {
    if (el.localName !== 'p') return false;
    const own = kid(el, 'pPr', 'contextualSpacing');
    if (own) return isOn(val(own) ?? '1');
    return isOn(this.styles.paraFlag(val(kid(el, 'pPr', 'pStyle')), 'contextualSpacing.val'));
  }

  /** Paragraphs of one style can ask for no space between them. */
  private closeUp(prev: Element | undefined, el: Element, before: Slab | undefined, slabs: Slab[]) {
    if (!this.sameStyle(prev, el)) return;
    if (this.contextual(el)) slabs[0].before = 0;
    if (before && this.contextual(prev!)) before.after = 0;
  }

  private blocks(els: Element[], width: number, story: Story): Slab[] {
    const out: Slab[] = [];
    let prev: Element | undefined;
    for (const el of this.flatten(els)) {
      const slabs = this.block(el, width, story);
      this.closeUp(prev, el, out[out.length - 1], slabs);
      out.push(...slabs);
      prev = el;
    }
    return out;
  }

  // ---- tables ----

  private table(tbl: Element, width: number, story: Story): Slab[] {
    const tblPr = kid(tbl, 'tblPr');
    const props = this.styles.tableProps(tblPr);
    const lookAt = this.styles.tableLook(tblPr);
    const rowsOf = (el: Element): Element[] =>
      kids(el).flatMap((c) => (c.localName === 'tr' ? (kid(c, 'trPr', 'del') ? [] : [c]) : /^(sdt|sdtContent|ins|customXml)$/.test(c.localName) ? rowsOf(c) : []));
    const cellsOf = (el: Element): Element[] =>
      kids(el).flatMap((c) => (c.localName === 'tc' ? [c] : /^(sdt|sdtContent|customXml)$/.test(c.localName) ? cellsOf(c) : []));
    const rows = rowsOf(tbl);
    const span = (tc: Element) => num(val(kid(tc, 'tcPr', 'gridSpan')), 1);
    const count = Math.max(1, ...rows.map((tr) => num(val(kid(tr, 'trPr', 'gridBefore'))) + cellsOf(tr).reduce((s, c) => s + span(c), 0)));

    let cols = kids(kid(tbl, 'tblGrid'), 'gridCol').map((c) => twips(attr(c, 'w')));
    if (cols.length < count || cols.some((w) => !w)) {
      const known = [...cols];
      cols = Array.from({ length: count }, (_, i) => known[i] || 0);
      for (const tr of rows) {
        let at = num(val(kid(tr, 'trPr', 'gridBefore')));
        for (const tc of cellsOf(tr)) {
          const w = kid(tc, 'tcPr', 'tcW');
          if (span(tc) === 1 && attr(w, 'type') === 'dxa' && !cols[at]) cols[at] = twips(attr(w, 'w'));
          at += span(tc);
        }
      }
      const missing = cols.filter((w) => !w).length;
      const spare = Math.max(missing * 30, width - cols.reduce((s, w) => s + w, 0));
      cols = cols.map((w) => w || spare / missing);
    }
    const pad = (side: 'left' | 'right' | 'top' | 'bottom', p: Props, from: string) => {
      const other = { left: 'start', right: 'end', top: 'top', bottom: 'bottom' }[side];
      return p[`${from}.${side}.w`] ?? p[`${from}.${other}.w`];
    };
    const padL = twips(pad('left', props, 'tblCellMar'), 5.4);
    let total = cols.reduce((s, w) => s + w, 0);
    const wanted = props['tblW.type'] === 'pct' ? (width * (props['tblW.w'].endsWith('%') ? num(props['tblW.w']) / 100 : num(props['tblW.w']) / 5000)) : 0;
    const limit = story.inCell ? width : width + 60;
    const scale = wanted > 0 ? wanted / total : total > limit ? limit / total : 1;
    if (Math.abs(scale - 1) > 0.01) cols = cols.map((w) => w * scale);
    total = cols.reduce((s, w) => s + w, 0);
    const x0 =
      props['jc.val'] === 'center' ? (width - total) / 2
      : /^(right|end)$/.test(props['jc.val'] ?? '') ? width - total
      : twips(props['tblInd.w']) - (this.oldTables && !story.inCell ? padL : 0);
    const edges = [x0];
    for (const w of cols) edges.push(edges[edges.length - 1] + w);

    interface Cell {
      row: number;
      from: number;
      to: number;
      merge?: string;
      p: Props;
      pads: [number, number, number, number];
      slabs: Slab[];
      rows: number;
      fill?: string;
    }
    const grid: Cell[][] = rows.map((tr, row) => {
      let at = num(val(kid(tr, 'trPr', 'gridBefore')));
      return cellsOf(tr).map((tc) => {
        const from = Math.min(at, cols.length - 1);
        at += span(tc);
        const to = Math.min(at, cols.length);
        const look = lookAt(row, from, rows.length, cols.length);
        const p = merge(look.cell, this.styles.flat(kid(tc, 'tcPr')));
        const vMerge = kid(tc, 'tcPr', 'vMerge');
        const pads = (['left', 'right', 'top', 'bottom'] as const).map((s) =>
          twips(pad(s, p, 'tcMar') ?? pad(s, props, 'tblCellMar'), s === 'left' || s === 'right' ? 5.4 : 0)
        ) as Cell['pads'];
        const fill = p['shd.val'] === 'solid' ? (colorOf(p['shd.color']) ?? '#000000') : colorOf(p['shd.fill']);
        const cell: Cell = { row, from, to, p, pads, slabs: [], rows: 1, fill, merge: vMerge && (val(vMerge) ?? 'continue') };
        if (cell.merge !== 'continue') {
          const inner = Math.max(10, edges[to] - edges[from] - pads[0] - pads[1]);
          cell.slabs = this.blocks(kids(tc), inner, { ...story, table: look, inBody: false, inCell: true, dark: isDark(fill), maxH: story.maxH - 10 });
        }
        return cell;
      });
    });
    const above = (row: number, cell: Cell) => grid[row]?.find((c) => c.from === cell.from);
    for (const cell of grid.flat())
      if (cell.merge === 'restart') while (above(cell.row + cell.rows, cell)?.merge === 'continue') cell.rows++;

    const need = (c: Cell) => stack(c.slabs).h + c.pads[2] + c.pads[3];
    const heights = rows.map((tr, row) => {
      const rule = kid(tr, 'trPr', 'trHeight');
      const asked = twips(val(rule));
      if (attr(rule, 'hRule') === 'exact') return asked;
      return Math.max(asked, 4, ...grid[row].filter((c) => c.rows === 1 && c.merge !== 'continue').map(need));
    });
    for (const c of grid.flat())
      if (c.rows > 1) {
        const got = heights.slice(c.row, c.row + c.rows).reduce((s, h) => s + h, 0);
        heights[c.row + c.rows - 1] += Math.max(0, need(c) - got);
      }

    const edgeOf = (c: Cell, side: 'top' | 'bottom' | 'left' | 'right') => {
      const outer =
        side === 'top' ? c.row === 0 : side === 'bottom' ? c.row + c.rows >= rows.length : side === 'left' ? c.from === 0 : c.to === cols.length;
      const inner = side === 'top' || side === 'bottom' ? 'insideH' : 'insideV';
      const other = { left: 'start', right: 'end', top: '', bottom: '' }[side];
      const keys = [`tcBorders.${side}`, `tcBorders.${other}`, ...(outer ? [] : [`tcBorders.${inner}`])];
      const own = keys.find((k) => c.p[`${k}.val`]);
      const [from, key] = own ? [c.p, own] : [props, `tblBorders.${outer ? side : inner}`];
      const kind = from[`${key}.val`];
      if (!kind || kind === 'nil' || kind === 'none') return null;
      return { w: Math.min(4, Math.max(0.5, num(from[`${key}.sz`], 4) / 8)), color: colorOf(from[`${key}.color`]) ?? '#000000' };
    };

    const rowSlab = (row: number, h: number, parts: { cell: Cell; slabs: Slab[]; dy: number; own: boolean }[], open?: 'top' | 'bottom'): Slab => {
      const ops: Op[] = [];
      const notes: Slab[] = [];
      for (const { cell, slabs, dy, own } of parts) {
        const [x, w] = [edges[cell.from], edges[cell.to] - edges[cell.from]];
        if (cell.fill && own) ops.push({ k: 'rect', x, y: 0, w, h, color: cell.fill });
        const { at } = stack(slabs);
        slabs.forEach((s, i) => {
          ops.push(...shiftOps(copyOps(s.ops), x + cell.pads[0], dy + at[i]));
          if (s.notes) notes.push(...s.notes);
        });
      }
      for (const cell of grid[row]) {
        const [x, w] = [edges[cell.from], edges[cell.to] - edges[cell.from]];
        const owner = cell.merge === 'continue' ? (grid.slice(0, row).reverse().map((r) => r.find((c) => c.from === cell.from && c.merge === 'restart')).find(Boolean) ?? cell) : cell;
        const lines = {
          top: cell.merge === 'continue' && open !== 'top' ? null : edgeOf(owner, 'top'),
          bottom: above(row + 1, cell)?.merge === 'continue' && open !== 'bottom' ? null : edgeOf(owner, 'bottom'),
          left: edgeOf(owner, 'left'),
          right: edgeOf(owner, 'right'),
        };
        if (lines.top) ops.push({ k: 'rect', x: x - lines.top.w / 2, y: -lines.top.w / 2, w: w + lines.top.w, h: lines.top.w, color: lines.top.color });
        if (lines.bottom) ops.push({ k: 'rect', x: x - lines.bottom.w / 2, y: h - lines.bottom.w / 2, w: w + lines.bottom.w, h: lines.bottom.w, color: lines.bottom.color });
        if (lines.left) ops.push({ k: 'rect', x: x - lines.left.w / 2, y: 0, w: lines.left.w, h, color: lines.left.color });
        if (lines.right) ops.push({ k: 'rect', x: x + w - lines.right.w / 2, y: 0, w: lines.right.w, h, color: lines.right.color });
      }
      const slab: Slab = { h, ops, before: 0, after: 0, notes: notes.length ? notes : undefined };
      const fixed = kid(rows[row], 'trPr', 'cantSplit') && isOn(val(kid(rows[row], 'trPr', 'cantSplit')) ?? '1');
      const tooTall = h > story.maxH;
      if ((!fixed || tooTall) && h > 40)
        slab.split = (space) => {
          let ok = false;
          const cut = parts.map((part) => {
            const { at } = stack(part.slabs);
            const n = part.slabs.findIndex((s, i) => part.dy + at[i] + s.h + part.cell.pads[3] > space);
            const keep = n < 0 ? part.slabs.length : n;
            if (keep) ok = true;
            if (!keep && part.slabs.length && !tooTall) return null;
            return { keep, part };
          });
          if (!ok || cut.some((c) => !c)) return null;
          const top = cut.map((c) => ({ ...c!.part, slabs: c!.part.slabs.slice(0, c!.keep) }));
          const rest = cut.map((c) => ({ ...c!.part, slabs: c!.part.slabs.slice(c!.keep), dy: c!.part.cell.pads[2] }));
          if (!rest.some((r) => r.slabs.length)) return null;
          const restH = Math.max(h - space, ...rest.map((r) => stack(r.slabs).h + r.cell.pads[2] + r.cell.pads[3]));
          return [rowSlab(row, space, top, 'bottom'), rowSlab(row, rest.some((r) => r.slabs.length) ? Math.min(restH, Math.max(...rest.map((r) => stack(r.slabs).h + r.cell.pads[2] + r.cell.pads[3]))) : restH, rest, 'top')];
        };
      return slab;
    };

    const out = rows.map((tr, row) => {
      const parts: { cell: Cell; slabs: Slab[]; dy: number; own: boolean }[] = [];
      for (const cell of grid.flat()) {
        if (cell.merge === 'continue') continue;
        if (row < cell.row || row >= cell.row + cell.rows) continue;
        const h = heights.slice(cell.row, cell.row + cell.rows).reduce((s, x) => s + x, 0);
        const done = heights.slice(cell.row, row).reduce((s, x) => s + x, 0);
        const spare = h - need(cell);
        const align = cell.p['vAlign.val'];
        const dy = cell.pads[2] + Math.max(0, align === 'center' ? spare / 2 : align === 'bottom' ? spare : 0);
        // Lines of a tall merged cell travel with the row they stand next to.
        const { at } = stack(cell.slabs);
        const here = cell.slabs
          .map((s, i) => ({ s, y: at[i] + dy - done }))
          .filter(({ y }) => cell.rows === 1 || ((y >= 0 || row === cell.row) && (y < heights[row] || row === cell.row + cell.rows - 1)));
        const lead = here[0] ? here[0].y - here[0].s.before : dy;
        parts.push({ cell, slabs: here.map(({ s }) => s), dy: lead, own: true });
      }
      const slab = rowSlab(row, heights[row], parts);
      if (grid[row].some((c) => c.merge) || attr(kid(tr, 'trPr', 'trHeight'), 'hRule') === 'exact') slab.split = heights[row] > story.maxH ? slab.split : undefined;
      slab.lid = (grid[row - 1] ?? []).flatMap((c): Op[] => {
        const edge = edgeOf(c, 'bottom');
        const x = edges[c.from];
        return edge ? [{ k: 'rect', x, y: -edge.w / 2, w: edges[c.to] - x, h: edge.w, color: edge.color }] : [];
      });
      return slab;
    });
    const heads = rows.findIndex((tr) => !(kid(tr, 'trPr', 'tblHeader') && isOn(val(kid(tr, 'trPr', 'tblHeader')) ?? '1')));
    if (heads > 0 && !story.inCell) {
      const top = out.slice(0, heads);
      const headH = top.reduce((s, r) => s + r.h, 0);
      let y = 0;
      const headOps = top.flatMap((r) => {
        const ops = shiftOps(copyOps(r.ops), 0, y);
        y += r.h;
        return ops;
      });
      top.forEach((r) => (r.keep = true));
      out.slice(heads).forEach((r) => (this.repeats.set(r, { ops: headOps, h: headH })));
    }
    return out.length ? out : [{ h: 0, ops: [], before: 0, after: 0 }];
  }

  private repeats = new Map<Slab, { ops: Op[]; h: number }>();

  // ---- pages ----

  private get page() {
    return this.pages[this.pages.length - 1];
  }

  private readSection(el: Element | undefined, before: Section | undefined): Section {
    const size = kid(el, 'pgSz');
    const mar = kid(el, 'pgMar');
    const w = twips(attr(size, 'w'), 595.3) || 595.3;
    const h = twips(attr(size, 'h'), 841.9) || 841.9;
    const side = (name: string, usual: number) => Math.abs(twips(attr(mar, name), usual));
    const [left, right] = [side('left', 90) + twips(attr(mar, 'gutter')), side('right', 90)];
    const inner = Math.max(50, w - left - right);
    const cols = kid(el, 'cols');
    const n = Math.max(1, num(attr(cols, 'num'), 1));
    const gap = twips(attr(cols, 'space'), 21.25);
    let columns = Array.from({ length: n }, (_, i) => ({ x: left + (i * (inner + gap)) / n, w: (inner + gap) / n - gap }));
    if (n > 1 && kids(cols, 'col').length === n) {
      let x = left;
      columns = kids(cols, 'col').map((c) => {
        const column = { x, w: twips(attr(c, 'w')) };
        x += column.w + twips(attr(c, 'space'));
        return column;
      });
    }
    const grid = kid(el, 'docGrid');
    const parts = new Map(before?.parts);
    for (const ref of kids(el))
      if (/^(header|footer)Reference$/.test(ref.localName)) {
        const path = this.links.get(attr(ref, 'id') ?? '');
        if (path) parts.set(`${ref.localName.slice(0, 6)}:${attr(ref, 'type') ?? 'default'}`, path);
      }
    const numbering = kid(el, 'pgNumType');
    return {
      type: val(kid(el, 'type')) ?? 'nextPage',
      w, h, left, right, columns, parts,
      top: side('top', 72),
      bottom: side('bottom', 72),
      header: side('header', 42.55),
      footer: side('footer', 49.6),
      grid: /lines|chars/i.test(attr(grid, 'type') ?? '') ? twips(attr(grid, 'linePitch')) : 0,
      first: !!kid(el, 'titlePg') && isOn(val(kid(el, 'titlePg')) ?? '1'),
      start: attr(numbering, 'start') === undefined ? undefined : num(attr(numbering, 'start')),
      format: attr(numbering, 'fmt'),
    };
  }

  private partFor(page: Page, kind: 'header' | 'footer'): string | undefined {
    const { parts, first } = page.section;
    if (first && page.first) return parts.get(`${kind}:first`);
    if (this.evenOdd && page.label % 2 === 0) return parts.get(`${kind}:even`);
    return parts.get(`${kind}:default`);
  }

  private margin(page: Page, kind: 'header' | 'footer', path: string): { slabs: Slab[]; floats: Drawing[]; h: number } {
    const { w, left, right } = page.section;
    const mark = this.hanging.length;
    const label = writeNumber(page.label, { upperRoman: 'upperRoman', lowerRoman: 'lowerRoman', upperLetter: 'upperLetter', lowerLetter: 'lowerLetter' }[page.section.format ?? ''] ?? 'decimal');
    const story: Story = { links: this.file.links(path), fields: [], maxH: 200, page: label, pages: String(this.pages.length) };
    const slabs = this.blocks(kids(this.file.xml(path).documentElement), w - left - right, story);
    const floats = this.hanging.splice(mark);
    const empty = kind === 'header' && !floats.length && slabs.every((s) => !s.ops.length);
    return { slabs, floats, h: empty ? 0 : stack(slabs).h };
  }

  private marginHeight(page: Page, kind: 'header' | 'footer'): number {
    const path = this.partFor(page, kind);
    if (!path) return 0;
    const key = `${path} ${page.section.w}`;
    let known = this.heads.get(key);
    if (!known) {
      try {
        known = { h: this.margin(page, kind, path).h };
      } catch {
        known = { h: 0 };
      }
      this.heads.set(key, known);
    }
    return known.h;
  }

  private newPage(section: Section, first = false) {
    const prev = this.pages[this.pages.length - 1];
    const label = first && section.start !== undefined ? section.start : prev ? prev.label + 1 : 1;
    const page: Page = { section, label, first, ops: [], under: [], notes: [], notesH: 0, floats: [], top: 0, bottom: 0 };
    this.pages.push(page);
    page.top = Math.max(section.top, section.header + this.marginHeight(page, 'header'));
    page.bottom = section.h - Math.max(section.bottom, section.footer + this.marginHeight(page, 'footer'));
    this.col = 0;
    this.colTop = this.y = page.top;
    this.colBottom = page.top;
    this.last = null;
  }

  private nextColumn() {
    const { section } = this.page;
    this.colBottom = Math.max(this.colBottom, this.y);
    if (this.col < section.columns.length - 1) {
      this.col++;
      this.y = this.colTop;
      this.last = null;
    } else this.newPage(section);
  }

  private get floor() {
    return this.page.bottom - this.page.notesH;
  }

  private clearFloats(y: number, h: number): number {
    const column = this.page.section.columns[this.col];
    for (const f of [...this.page.floats].sort((a, b) => a.y - b.y))
      if (f.wrap === 'block' && y < f.y + f.h && y + h > f.y + 0.5 && f.x < column.x + column.w && f.x + f.w > column.x) y = f.y + f.h;
    return y;
  }

  private place(slabs: Slab[]) {
    this.waiting.push(...slabs);
    if (this.waiting[this.waiting.length - 1]?.keep) return;
    this.settle();
  }

  private settle() {
    const queue = this.waiting;
    this.waiting = [];
    while (queue.length) {
      const slab = queue.shift()!;
      if (slab.start) {
        const used = this.last !== null || this.page.ops.length > 0;
        if (slab.start === 'column') this.nextColumn();
        else if (used) this.newPage(this.page.section);
      }
      const gap = this.last ? Math.max(this.last.after, slab.before) : this.pages.length === 1 || slab.start ? slab.before : 0;
      let y = this.clearFloats(this.y + gap, slab.h);
      let need = slab.h;
      for (let i = 0, s = slab; s.keep && queue[i] && !queue[i].start; s = queue[i++]) need += Math.max(s.after, queue[i].before) + queue[i].h;
      const pageH = this.page.bottom - this.page.top;
      if (need > pageH * 0.8) need = slab.h;
      const notesOf = (s: Slab) => (s.notes ? stack(s.notes).h + (this.page.notes.length ? 0 : 10) : 0);
      const roomFor = Math.max(this.page.top + 40, this.floor) - (notesOf(slab) < pageH / 2 ? notesOf(slab) : 0);
      if (y + need > roomFor + 0.5) {
        const parts = slab.split && roomFor - y > 30 ? slab.split(roomFor - y) : null;
        if (parts) {
          const repeat = this.repeats.get(slab);
          if (repeat) this.repeats.set(parts[1], repeat);
          this.put(parts[0], y);
          queue.unshift(parts[1]);
          this.nextColumn();
          this.repeatHead(parts[1]);
          continue;
        }
        if (slab.spare) continue;
        if (this.last) {
          this.nextColumn();
          this.repeatHead(slab);
          queue.unshift({ ...slab, start: undefined });
          continue;
        }
        y = Math.max(this.y, this.clearFloats(this.y, 0));
      }
      this.put(slab, y);
    }
  }

  private repeatHead(slab: Slab) {
    const head = this.repeats.get(slab);
    if (!head) return;
    this.put({ h: head.h, ops: copyOps(head.ops), before: 0, after: 0 }, this.y);
  }

  private put(slab: Slab, y: number) {
    const page = this.page;
    if (slab.lid && !this.last) slab.ops.push(...slab.lid);
    page.ops.push(...shiftOps(slab.ops, page.section.columns[this.col].x, y));
    if (slab.notes) {
      page.notesH += stack(slab.notes).h + (page.notes.length ? 0 : 10);
      page.notes.push(...slab.notes);
    }
    this.y = y + slab.h;
    this.colBottom = Math.max(this.colBottom, this.y);
    this.last = slab;
  }

  private spot(d: Drawing, page: Page, y: number, column: { x: number; w: number }): { x: number; y: number } {
    const s = page.section;
    const f = d.float!;
    const areas: Record<string, [number, number]> = {
      page: [0, s.w], margin: [s.left, s.w - s.left - s.right], leftMargin: [0, s.left], rightMargin: [s.w - s.right, s.right],
      insideMargin: [0, s.left], outsideMargin: [s.w - s.right, s.right],
    };
    const [ax, aw] = areas[f.x.from] ?? [column.x, column.w];
    const x = f.x.align === 'center' ? ax + (aw - d.w) / 2 : /right|outside/.test(f.x.align ?? '') ? ax + aw - d.w : f.x.align ? ax : ax + f.x.offset;
    const tall: Record<string, [number, number]> = { page: [0, s.h], margin: [s.top, s.h - s.top - s.bottom], topMargin: [0, s.top], bottomMargin: [s.h - s.bottom, s.bottom] };
    const area = tall[f.y.from];
    if (!area) return { x, y: y + f.y.offset };
    const top = f.y.align === 'center' ? area[0] + (area[1] - d.h) / 2 : /bottom|outside/.test(f.y.align ?? '') ? area[0] + area[1] - d.h : f.y.align ? area[0] : area[0] + f.y.offset;
    return { x, y: top };
  }

  /** Put anchored pictures on the page. Returns how much room they leave beside them for the text. */
  private anchor(floats: Drawing[], y: number) {
    for (const d of floats) {
      const f = d.float!;
      const column = this.page.section.columns[this.col];
      if (d.w > this.page.section.w) this.scaleOps(d, column.w / d.w);
      const at = this.spot(d, this.page, y, column);
      at.y = Math.max(0, Math.min(at.y, this.page.section.h - d.h - 10));
      if (f.wrap !== 'none' && at.y + d.h > this.page.bottom) at.y = Math.max(this.page.top, this.page.bottom - d.h);
      (f.behind ? this.page.under : this.page.ops).push(...shiftOps(d.ops, at.x, at.y));
      if (f.wrap === 'none') continue;
      const leftRoom = at.x - column.x;
      const rightRoom = column.x + column.w - at.x - d.w;
      const wide = f.wrap === 'block' || Math.max(leftRoom, rightRoom) < column.w * 0.3;
      this.page.floats.push({ x: at.x - f.gap, y: at.y, w: d.w + f.gap * 2, h: d.h + 2, wrap: wide ? 'block' : 'side' });
    }
  }

  private besides(y: number): { left: number; right: number } | undefined {
    const column = this.page.section.columns[this.col];
    const out = { left: 0, right: 0 };
    for (const f of this.page.floats) {
      if (f.wrap !== 'side' || y + 12 < f.y || y > f.y + f.h - 4) continue;
      const middle = f.x + f.w / 2;
      if (middle < column.x || middle > column.x + column.w) continue;
      if (middle < column.x + column.w / 2) out.left = Math.max(out.left, f.x + f.w - column.x);
      else out.right = Math.max(out.right, column.x + column.w - f.x);
    }
    return out.left || out.right ? out : undefined;
  }

  private links = new Map<string, string>();

  run() {
    this.links = this.file.links(this.root);
    const body = kid(this.file.xml(this.root).documentElement, 'body');
    if (!body) throw new Error('这个 Word 文件里没有正文。');
    const sections: { set: Section; els: Element[] }[] = [];
    let els: Element[] = [];
    const close = (el: Element | undefined) => {
      sections.push({ set: this.readSection(el, sections[sections.length - 1]?.set), els });
      els = [];
    };
    for (const el of this.flatten(kids(body))) {
      els.push(el);
      const end = kid(el, 'pPr', 'sectPr');
      if (end) close(end);
    }
    if (els.length || !sections.length) close(kid(body, 'sectPr'));

    const fields: Field[] = [];
    sections.forEach(({ set, els: blocks }, i) => {
      const prev = sections[i - 1]?.set;
      const flows = i > 0 && set.type === 'continuous' && prev!.w === set.w && prev!.h === set.h;
      this.grid = set.grid;
      if (!flows) {
        this.newPage(set, true);
        if ((set.type === 'oddPage' && this.page.label % 2 === 0) || (set.type === 'evenPage' && this.page.label % 2 === 1)) this.page.label++;
      } else {
        this.page.section = { ...set, parts: this.page.section.parts, first: this.page.section.first };
        this.y = this.colTop = Math.max(this.y, this.colBottom);
        this.col = 0;
      }
      const next = sections[i + 1]?.set;
      const balance = set.columns.length > 1 && next?.type === 'continuous';
      this.flow(blocks, set, fields, balance);
      if (flows && this.page.section.parts !== set.parts && this.page.section.w === set.w) this.page.section = { ...this.page.section, columns: set.columns };
    });
    if (this.endNotes.length) this.place([{ h: 1, ops: [{ k: 'rect', x: 0, y: 0, w: 140, h: 0.5, color: '#000000' }], before: 14, after: 6 }, ...this.endNotes]);
    this.settle();
    for (const page of this.pages) this.finish(page);
  }

  private flow(els: Element[], set: Section, fields: Field[], balance: boolean) {
    const width = set.columns[0].w;
    const story: Story = { links: this.links, fields, maxH: this.page.bottom - this.page.top, inBody: true };
    let prev: Element | undefined;
    let tail: Slab | undefined;
    if (balance) {
      const slabs = this.blocks(els, width, story);
      this.anchor(this.hanging.splice(0), this.y);
      const each = stack(slabs).h / set.columns.length + 8;
      const bottom = this.page.bottom;
      if (this.y + each < bottom) this.page.bottom = this.y + each;
      const page = this.page;
      this.place(slabs);
      this.settle();
      page.bottom = bottom;
      return;
    }
    for (const el of els) {
      const pending = this.waiting.reduce((s, w) => s + w.h + w.after, 0);
      const guess = this.y + pending + (this.last?.after ?? 0);
      const sides = this.page.floats.length ? this.besides(guess) : undefined;
      const undo = find(el, 'anchor') || find(el, 'pict') ? this.save() : undefined;
      let slabs = this.block(el, set.columns[this.col]?.w ?? width, story, sides);
      const floats = this.hanging.splice(0);
      this.closeUp(prev, el, tail, slabs);
      if (floats.length) {
        this.settle();
        const tallest = Math.max(0, ...floats.filter((d) => d.float!.wrap !== 'none' && !/page|margin/i.test(d.float!.y.from)).map((d) => d.float!.y.offset + d.h));
        const first = slabs[0];
        const space = this.last ? Math.max(this.last.after, first.before) : 0;
        if (first.start) this.newPage(this.page.section);
        else if (this.last && this.y + space + Math.max(first.h, Math.min(tallest, story.maxH * 0.9)) > this.floor) this.nextColumn();
        first.start = undefined;
        this.anchor(floats, this.y + (this.last ? space : 0));
        const beside = this.besides(this.y + space);
        if (beside && undo) {
          undo();
          const before = first.before;
          slabs = this.block(el, width, story, beside);
          slabs[0].before = before;
          this.hanging.length = 0;
        }
      }
      if (kid(el, 'pPr', 'sectPr') && slabs.length === 1 && !slabs[0].ops.length && !slabs[0].start) slabs[0].spare = true;
      tail = slabs[slabs.length - 1];
      this.place(slabs);
      prev = el;
    }
    this.settle();
  }

  /** Lets a paragraph be set a second time without counting its list number and notes twice. */
  private save(): () => void {
    const [counts, notes, ends] = [this.styles.save(), this.noteCount, this.endNotes.length];
    return () => {
      counts();
      this.noteCount = notes;
      this.endNotes.length = ends;
    };
  }

  private finish(page: Page) {
    const s = page.section;
    this.grid = 0;
    const margins: Op[] = [];
    for (const kind of ['header', 'footer'] as const) {
      const path = this.partFor(page, kind);
      if (!path) continue;
      try {
        const { slabs, floats, h } = this.margin(page, kind, path);
        const top = kind === 'header' ? s.header : s.h - s.footer - h;
        const { at } = stack(slabs);
        slabs.forEach((slab, i) => margins.push(...shiftOps(slab.ops, s.left, top + at[i])));
        for (const d of floats) {
          const spot = this.spot(d, page, top, { x: s.left, w: s.w - s.left - s.right });
          margins.push(...shiftOps(d.ops, spot.x, spot.y));
        }
      } catch {
        // A page without its header is still worth reading.
      }
    }
    page.under.unshift(...margins);
    if (page.notes.length) {
      const { h, at } = stack(page.notes);
      const top = page.bottom - h;
      page.ops.push({ k: 'rect', x: s.left, y: top - 5, w: Math.min(144, s.w / 3), h: 0.5, color: '#000000' });
      page.notes.forEach((n, i) => page.ops.push(...shiftOps(n.ops, s.left, top + at[i])));
    }
  }
}

// ---- painting ----

type Pictures = (path: string) => Promise<ImageBitmap | null>;

function pictureStore(file: OfficeFile): { get: Pictures; close(): void } {
  const known = new Map<string, Promise<ImageBitmap | null>>();
  return {
    get(path) {
      let found = known.get(path);
      if (!found) {
        found = (async () => {
          if (!path || !file.has(path) || /\.(wmf|emf)$/i.test(path)) return null;
          const kind = /\.svg$/i.test(path) ? 'image/svg+xml' : '';
          return createImageBitmap(new Blob([file.bytes(path) as BlobPart], { type: kind }));
        })().catch(() => null);
        known.set(path, found);
      }
      return found;
    },
    close() {
      for (const p of known.values()) void p.then((b) => b?.close());
      known.clear();
    },
  };
}

function paint(ctx: CanvasRenderingContext2D, ops: Op[], images: Map<string, ImageBitmap | null>) {
  for (const op of ops) {
    if (op.k === 'text') paintLine(ctx, op.line, op.x, op.y);
    else if (op.k === 'rect') {
      ctx.fillStyle = op.color;
      ctx.fillRect(op.x, op.y, op.w, op.h);
    } else if (op.k === 'path') {
      ctx.beginPath();
      op.points.forEach(([x, y], i) => (i ? ctx.lineTo(op.x + x, op.y + y) : ctx.moveTo(op.x + x, op.y + y)));
      if (op.fill) {
        ctx.fillStyle = op.fill;
        ctx.fill();
      }
      if (op.line) {
        ctx.strokeStyle = op.line;
        ctx.lineWidth = op.thick;
        ctx.stroke();
      }
    } else {
      const image = images.get(op.path);
      ctx.save();
      ctx.translate(op.x + op.w / 2, op.y + op.h / 2);
      if (image) {
        ctx.rotate(op.turn);
        ctx.scale(op.flip?.includes('h') ? -1 : 1, op.flip?.includes('v') ? -1 : 1);
        const [l, t, r, b] = op.crop;
        ctx.drawImage(image, l * image.width, t * image.height, (1 - l - r) * image.width, (1 - t - b) * image.height, -op.w / 2, -op.h / 2, op.w, op.h);
      } else {
        ctx.fillStyle = '#f2f2f2';
        ctx.fillRect(-op.w / 2, -op.h / 2, op.w, op.h);
        ctx.strokeStyle = '#bbbbbb';
        ctx.lineWidth = 0.5;
        ctx.strokeRect(-op.w / 2, -op.h / 2, op.w, op.h);
        ctx.fillStyle = '#777777';
        ctx.font = `${Math.min(10, op.h * 0.7)}px sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(`${op.note}无法显示`, 0, 0, op.w);
      }
      ctx.restore();
    }
  }
}

/** Read paragraph by paragraph: Word already says where each one ends, so neighbours never run together. */
function readOps(ops: Op[]): PageText {
  const out: PageText = { glyphs: [], spans: [] };
  let runs: TextRun[] = [];
  let para: number | undefined;
  let lines = 0;
  const flush = () => {
    if (!runs.length) return;
    const { glyphs, spans } = readPage(runs, glyphWidth, true);
    const at = out.glyphs.length;
    let most = -1;
    for (const g of glyphs) {
      most = Math.max(most, g.line);
      out.glyphs.push({ ...g, line: g.line + lines });
    }
    for (const s of spans) out.spans.push({ from: s.from + at, to: s.to + at });
    lines += most + 1;
    runs = [];
  };
  for (const op of ops) {
    if (op.k !== 'text') continue;
    if (op.para !== para) flush();
    para = op.para;
    runs.push(...paintLine(null, op.line, op.x, op.y));
  }
  flush();
  return out;
}

function toDocPage(page: Page, pictures: Pictures): DocPage {
  const { w: width, h: height } = page.section;
  const ops = [...page.under, ...page.ops];
  return {
    width,
    height,
    draw(canvas, scale, region = [0, 0, width, height]) {
      const [x, y, w, h] = region;
      canvas.width = Math.round(w * scale);
      canvas.height = Math.round(h * scale);
      let stopped = false;
      const work = async () => {
        const paths = new Set(ops.flatMap((op) => (op.k === 'image' ? [op.path] : [])));
        const images = new Map(await Promise.all([...paths].map(async (p) => [p, await pictures(p)] as const)));
        if (stopped) throw new Error('不用画了');
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('这台电脑画不出这一页。');
        ctx.setTransform(scale, 0, 0, scale, -x * scale, -y * scale);
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(x, y, w, h);
        paint(ctx, ops, images);
      };
      return { done: work(), cancel: () => void (stopped = true) };
    },
    text: async () => readOps(ops),
  };
}

export async function openDocx(bytes: ArrayBuffer): Promise<LectureDoc> {
  const file = openOffice(bytes);
  const root = file.has('word/document.xml')
    ? 'word/document.xml'
    : ([...file.links('/').values()].find((p) => /document.*\.xml$/.test(p)) ?? 'word/document.xml');
  const layout = new Layout(file, root);
  layout.run();
  const pictures = pictureStore(file);
  return {
    pageCount: layout.pages.length,
    page: async (number) => toDocPage(layout.pages[number - 1], pictures.get),
    close: () => pictures.close(),
  };
}
