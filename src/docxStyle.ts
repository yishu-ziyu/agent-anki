import type { OfficeFile } from './office.js';

/** Word settings as flat keys such as `spacing.line` or `pBdr.top.val`, so that layers merge with one assignment. */
export type Props = Record<string, string>;

export function kids(el: Element | null | undefined, name?: string): Element[] {
  const out: Element[] = [];
  for (let n = el?.firstChild; n; n = n.nextSibling)
    if (n.nodeType === 1 && (!name || (n as Element).localName === name)) out.push(n as Element);
  return out;
}

export const kid = (el: Element | null | undefined, ...path: string[]): Element | undefined =>
  path.reduce<Element | undefined>((at, name) => kids(at, name)[0], el ?? undefined);

export function find(el: Element | null | undefined, name: string): Element | undefined {
  for (const c of kids(el)) {
    const hit = c.localName === name ? c : find(c, name);
    if (hit) return hit;
  }
  return undefined;
}

export function attr(el: Element | null | undefined, name: string): string | undefined {
  for (let i = 0; el && i < el.attributes.length; i++) {
    const a = el.attributes[i];
    if (a.localName === name || a.nodeName === name) return a.value;
  }
  return undefined;
}

export const val = (el: Element | null | undefined) => attr(el, 'val');
export const num = (s: string | undefined, otherwise = 0) => {
  const n = parseFloat(s ?? '');
  return Number.isFinite(n) ? n : otherwise;
};
export const twips = (s: string | undefined, otherwise = 0) => (s === undefined ? otherwise : num(s) / 20);
export const isOn = (s: string | undefined) => s !== undefined && !/^(0|false|off|none)$/.test(s);

const SKIP = new Set(['rPr', 'sectPr', 'pPrChange', 'rPrChange', 'tcPrChange', 'tblPrChange', 'trPrChange', 'tabs', 'ins', 'del']);

export function merge(...layers: (Props | undefined)[]): Props {
  const out: Props = {};
  for (const layer of layers) {
    if (!layer) continue;
    // Word writes firstLineChars="0" just to say that it counts in points here, not to undo a hanging indent.
    if ('ind.firstLine' in layer || num(layer['ind.firstLineChars'])) {
      delete out['ind.hanging'];
      delete out['ind.hangingChars'];
    }
    if ('ind.hanging' in layer || 'ind.hangingChars' in layer) {
      delete out['ind.firstLine'];
      delete out['ind.firstLineChars'];
    }
    const tabs = [out.tabs, layer.tabs].filter(Boolean).join(' ');
    Object.assign(out, layer);
    if (tabs) out.tabs = tabs;
  }
  return out;
}

const CIRCLED = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳';

function chinese(n: number, digits: string, units: string[]): string {
  if (n <= 0 || n > 9999) return String(n);
  let out = '';
  const places = String(n).split('').map(Number);
  places.forEach((d, i) => {
    const unit = units[places.length - 1 - i];
    if (d) out += digits[d] + unit;
    else if (out && !out.endsWith(digits[0]) && places.slice(i).some(Boolean)) out += digits[0];
  });
  return units[1] === '十' ? out.replace(/^一十/, '十') : out;
}

function letters(n: number) {
  return String.fromCharCode(65 + ((n - 1) % 26)).repeat(Math.ceil(n / 26));
}

function roman(n: number) {
  const steps: [number, string][] = [
    [1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'],
    [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I'],
  ];
  let out = '';
  for (const [size, mark] of steps) for (; n >= size; n -= size) out += mark;
  return out;
}

export function writeNumber(n: number, format = 'decimal'): string {
  if (format === 'none') return '';
  if (/^decimalEnclosedCircle/.test(format)) return CIRCLED[n - 1] ?? String(n);
  if (format === 'decimalZero') return String(n).padStart(2, '0');
  if (/^decimalFullWidth/.test(format)) return String(n).replace(/\d/g, (d) => String.fromCharCode(0xff10 + Number(d)));
  if (format === 'upperLetter') return letters(n);
  if (format === 'lowerLetter') return letters(n).toLowerCase();
  if (format === 'upperRoman') return roman(n);
  if (format === 'lowerRoman') return roman(n).toLowerCase();
  if (/legal/i.test(format)) return chinese(n, '零壹贰叁肆伍陆柒捌玖', ['', '拾', '佰', '仟']);
  if (/chinese|taiwanese|japanese|ideographDigital/i.test(format)) return chinese(n, '〇一二三四五六七八九', ['', '十', '百', '千']);
  if (format === 'ideographTraditional') return '甲乙丙丁戊己庚辛壬癸'[(n - 1) % 10];
  if (format === 'ideographZodiac') return '子丑寅卯辰巳午未申酉戌亥'[(n - 1) % 12];
  return String(n);
}

const WINGDINGS: Record<number, string> = {
  0x6c: '●', 0x6d: '❍', 0x6e: '■', 0x6f: '□', 0x70: '❐', 0x71: '❑', 0x72: '❒', 0x75: '◆', 0x76: '❖', 0x77: '◆',
  0x9f: '•', 0xa1: '○', 0xa7: '▪', 0xa8: '◻', 0xb2: '✧', 0xc4: '↙', 0xd8: '➢', 0xdf: '←', 0xe0: '→', 0xe1: '↑', 0xe2: '↓',
  0xe8: '➔', 0xf0: '⇨', 0xfb: '✗', 0xfc: '✓', 0xfd: '☒', 0xfe: '☑', 0x46: '☞', 0x4a: '☺', 0xab: '★',
};
const SYMBOL_LETTERS = 'ΑΒΧΔΕΦΓΗΙϑΚΛΜΝΟΠΘΡΣΤΥςΩΞΨΖ';
const SYMBOL_SMALL = 'αβχδεφγηιϕκλμνοπθρστυϖωξψζ';
const SYMBOL: Record<number, string> = {
  0xa3: '≤', 0xa5: '∞', 0xab: '↔', 0xac: '←', 0xad: '↑', 0xae: '→', 0xaf: '↓', 0xb0: '°', 0xb1: '±', 0xb3: '≥', 0xb4: '×',
  0xb6: '∂', 0xb7: '•', 0xb8: '÷', 0xb9: '≠', 0xba: '≡', 0xbb: '≈', 0xbc: '…', 0xc7: '∩', 0xc8: '∪', 0xcc: '⊂', 0xcd: '⊆',
  0xce: '∈', 0xcf: '∉', 0xd1: '∇', 0xd5: '∏', 0xd6: '√', 0xd7: '⋅', 0xd9: '∧', 0xda: '∨', 0xde: '⇒', 0xe5: '∑', 0xf2: '∫',
  0xe6: '⎛', 0xe7: '⎜', 0xe8: '⎝', 0xe9: '⎡', 0xea: '⎢', 0xeb: '⎣', 0xec: '⎧', 0xed: '⎨', 0xee: '⎩', 0xef: '⎪',
  0xf6: '⎞', 0xf7: '⎟', 0xf8: '⎠', 0xf9: '⎤', 0xfa: '⎥', 0xfb: '⎦', 0xfc: '⎫', 0xfd: '⎬', 0xfe: '⎭', 0xa2: '′', 0xb2: '″',
  0x22: '∀', 0x24: '∃', 0x2d: '−', 0x5e: '⊥', 0x7e: '∼',
};

/** Symbol fonts keep pictures behind private codes; without the font only a real character shows. */
export function plainSymbol(text: string, font = ''): string {
  const symbol = /^symbol/i.test(font);
  if (!symbol && !/wingdings|webdings/i.test(font) && !/[\uf000-\uf0ff]/.test(text)) return text;
  return Array.from(text, (c) => {
    const code = c.charCodeAt(0);
    const at = code >= 0xf000 && code <= 0xf0ff ? code - 0xf000 : code < 0x100 ? code : -1;
    if (at <= 0x20) return c;
    if (!symbol) return WINGDINGS[at] ?? (code >= 0xf000 ? '•' : c);
    if (at >= 65 && at <= 90) return SYMBOL_LETTERS[at - 65];
    if (at >= 97 && at <= 122) return SYMBOL_SMALL[at - 97];
    return SYMBOL[at] ?? (at < 0x80 ? String.fromCharCode(at) : '•');
  }).join('');
}

interface Style {
  type: string;
  basedOn?: string;
  p: Props;
  r: Props;
  el: Element;
}

interface Level {
  start: number;
  format: string;
  text: string;
  suffix: string;
  legal: boolean;
  style?: string;
  p: Props;
  r: Props;
}

export interface Label {
  text: string;
  suffix: string;
  r: Props;
}

export interface ParaStyle {
  id: string;
  p: Props;
  /** Run settings every run of the paragraph starts from. */
  r: Props;
  label?: Label;
}

export interface TableLook {
  p: Props;
  r: Props;
  cell: Props;
}

const MAIN_FONTS = { minor: { latin: 'Calibri', ea: '宋体' }, major: { latin: 'Cambria', ea: '宋体' } };

/** Styles, theme and list numbering of one document. */
export class Styles {
  private styles = new Map<string, Style>();
  private theme: Record<'minor' | 'major', { latin: string; ea: string }> = MAIN_FONTS;
  private colors = new Map<string, string>();
  private docP: Props = {};
  private docR: Props = {};
  private plain = '';
  private lists = new Map<string, { abstract: string; levels: Map<number, Level>; starts: Map<number, number> }>();
  private counts = new Map<string, number[]>();
  private started = new Set<string>();

  constructor(file: OfficeFile) {
    const part = (path: string) => {
      try {
        return file.has(path) ? file.xml(path).documentElement : undefined;
      } catch {
        return undefined;
      }
    };
    this.readTheme(part('word/theme/theme1.xml'), attr(kid(part('word/settings.xml'), 'themeFontLang'), 'eastAsia') ?? 'zh-CN');
    const styles = part('word/styles.xml');
    this.docP = this.flat(kid(styles, 'docDefaults', 'pPrDefault', 'pPr'));
    this.docR = this.flat(kid(styles, 'docDefaults', 'rPrDefault', 'rPr'));
    for (const el of kids(styles, 'style')) {
      const id = attr(el, 'styleId') ?? '';
      const type = attr(el, 'type') ?? 'paragraph';
      this.styles.set(id, {
        type,
        basedOn: val(kid(el, 'basedOn')),
        p: this.flat(kid(el, 'pPr')),
        r: this.flat(kid(el, 'rPr')),
        el,
      });
      if (type === 'paragraph' && isOn(attr(el, 'default'))) this.plain = id;
    }
    this.readLists(part('word/numbering.xml'));
  }

  private readTheme(root: Element | undefined, language: string) {
    const fonts = find(root, 'fontScheme');
    const script = /tw|hk/i.test(language) ? 'Hant' : /ja/i.test(language) ? 'Jpan' : 'Hans';
    const read = (el: Element | undefined, or: { latin: string; ea: string }) => ({
      latin: attr(kid(el, 'latin'), 'typeface') || or.latin,
      ea:
        attr(kid(el, 'ea'), 'typeface') ||
        attr(kids(el, 'font').find((f) => attr(f, 'script') === script), 'typeface') ||
        or.ea,
    });
    this.theme = {
      minor: read(kid(fonts, 'minorFont'), MAIN_FONTS.minor),
      major: read(kid(fonts, 'majorFont'), MAIN_FONTS.major),
    };
    for (const c of kids(find(root, 'clrScheme'))) {
      const color = kids(c)[0];
      this.colors.set(c.localName, attr(color, 'lastClr') ?? val(color) ?? '000000');
    }
  }

  /** The colour inside a DrawingML fill or line. */
  drawColor(el: Element | undefined): string | undefined {
    const c = kids(el).find((k) => /Clr$/.test(k.localName));
    if (!c) return undefined;
    const names: Record<string, string> = { tx1: 'dk1', bg1: 'lt1', tx2: 'dk2', bg2: 'lt2' };
    const name = val(c) ?? '';
    const hex = c.localName === 'srgbClr' ? name : c.localName === 'sysClr' ? attr(c, 'lastClr') : this.colors.get(names[name] ?? name);
    if (!hex || !/^[\da-f]{6}$/i.test(hex)) return '#000000';
    const mod = num(val(kid(c, 'lumMod')), 100000) / 100000;
    const off = num(val(kid(c, 'lumOff'))) / 100000;
    const shade = num(val(kid(c, 'shade')), 100000) / 100000;
    const mix = (at: number) => {
      const v = (parseInt(hex.slice(at, at + 2), 16) / 255) * mod * shade + off;
      return Math.round(Math.min(1, v) * 255).toString(16).padStart(2, '0');
    };
    return `#${mix(0)}${mix(2)}${mix(4)}`;
  }

  flat(el: Element | null | undefined, prefix = ''): Props {
    const out: Props = {};
    for (const c of kids(el)) {
      if (SKIP.has(c.localName)) {
        if (c.localName === 'tabs')
          out.tabs = kids(c, 'tab').map((t) => `${attr(t, 'pos')}:${val(t)}:${attr(t, 'leader') ?? ''}`).join(' ');
        continue;
      }
      const key = prefix + c.localName;
      for (let i = 0; i < c.attributes.length; i++) out[`${key}.${c.attributes[i].localName}`] = c.attributes[i].value;
      const inner = kids(c);
      if (inner.length) Object.assign(out, this.flat(c, `${key}.`));
      else if (!c.attributes.length) out[`${key}.val`] = '1';
    }
    if (!prefix)
      for (const [slot, from] of [['ascii', 'asciiTheme'], ['hAnsi', 'hAnsiTheme'], ['eastAsia', 'eastAsiaTheme']]) {
        const theme = out[`rFonts.${from}`];
        if (theme) out[`rFonts.${slot}`] = this.theme[/^major/.test(theme) ? 'major' : 'minor'][/EastAsia$/.test(theme) ? 'ea' : 'latin'];
      }
    return out;
  }

  private chain(id: string | undefined): Style[] {
    const out: Style[] = [];
    for (let s = this.styles.get(id ?? ''); s && !out.includes(s); s = this.styles.get(s.basedOn ?? '')) out.unshift(s);
    return out;
  }

  runStyle(id: string | undefined): Props {
    return merge(...this.chain(id).map((s) => s.r));
  }

  paraFlag(id: string | undefined, key: string): string | undefined {
    return merge(...this.chain(id ?? this.plain).map((s) => s.p))[key];
  }

  /** Remember the list counters; the returned function puts them back. */
  save(): () => void {
    const counts = new Map([...this.counts].map(([k, v]) => [k, [...v]]));
    const started = new Set(this.started);
    return () => {
      this.counts = counts;
      this.started = started;
    };
  }

  /** Settings of one paragraph. Counts list items, so call it once per paragraph and in order. */
  para(pPr: Element | undefined, table?: TableLook): ParaStyle {
    const id = val(kid(pPr, 'pStyle')) ?? this.plain;
    const chain = this.chain(id);
    const style = merge(...chain.map((s) => s.p));
    const own = this.flat(pPr);
    const r = merge(this.docR, table?.r, ...chain.map((s) => s.r));
    const base = merge(this.docP, table?.p);
    const listId = own['numPr.numId.val'] ?? style['numPr.numId.val'];
    const list = this.lists.get(listId ?? '');
    if (!list || listId === '0') return { id, r, p: merge(base, style, own) };

    const styled = [...list.levels].find(([, l]) => l.style && chain.some((s) => s === this.styles.get(l.style!)));
    const depth = num(own['numPr.ilvl.val'] ?? style['numPr.ilvl.val'], styled?.[0] ?? 0);
    const level = list.levels.get(depth);
    if (!level) return { id, r, p: merge(base, style, own) };
    const direct = 'numPr.numId.val' in own;
    const p = direct ? merge(base, style, level.p, own) : merge(base, level.p, style, own);

    const counts = this.counts.get(list.abstract) ?? [];
    this.counts.set(list.abstract, counts);
    const fresh = !this.started.has(listId!);
    this.started.add(listId!);
    if (fresh) for (const [at] of list.starts) delete counts[at];
    const startOf = (at: number) => list.starts.get(at) ?? list.levels.get(at)?.start ?? 1;
    for (let i = 0; i < depth; i++) counts[i] ??= startOf(i);
    counts[depth] = counts[depth] === undefined ? startOf(depth) : counts[depth] + 1;
    counts.length = depth + 1;

    const text =
      level.format === 'bullet'
        ? plainSymbol(level.text, level.r['rFonts.ascii'] ?? level.r['rFonts.hAnsi'])
        : level.text.replace(/%(\d)/g, (_, n: string) => {
            const at = Number(n) - 1;
            const format = level.legal ? 'decimal' : list.levels.get(at)?.format;
            return writeNumber(counts[at] ?? startOf(at), format);
          });
    const mark = this.flat(kid(pPr, 'rPr'));
    return { id, r, p, label: { text, suffix: level.suffix, r: merge(r, mark, level.r) } };
  }

  private readLists(root: Element | undefined) {
    const readLevel = (el: Element): Level => ({
      start: num(val(kid(el, 'start')), 1),
      format: val(kid(el, 'numFmt')) ?? val(find(el, 'numFmt')) ?? 'decimal',
      text: val(kid(el, 'lvlText')) ?? '',
      suffix: val(kid(el, 'suff')) ?? 'tab',
      legal: kid(el, 'isLgl') !== undefined && isOn(val(kid(el, 'isLgl')) ?? '1'),
      style: val(kid(el, 'pStyle')),
      p: this.flat(kid(el, 'pPr')),
      r: this.flat(kid(el, 'rPr')),
    });
    const levelsOf = (el: Element | undefined) =>
      new Map(kids(el, 'lvl').map((l) => [num(attr(l, 'ilvl')), readLevel(l)] as const));
    const abstracts = new Map(kids(root, 'abstractNum').map((el) => [attr(el, 'abstractNumId') ?? '', el]));
    const byStyle = new Map([...abstracts].flatMap(([id, el]) => (kid(el, 'styleLink') ? [[val(kid(el, 'styleLink'))!, id] as const] : [])));
    for (const el of kids(root, 'num')) {
      let abstract = val(kid(el, 'abstractNumId')) ?? '';
      const linked = val(kid(abstracts.get(abstract), 'numStyleLink'));
      if (linked) abstract = byStyle.get(linked) ?? abstract;
      const levels = levelsOf(abstracts.get(abstract));
      const starts = new Map<number, number>();
      for (const change of kids(el, 'lvlOverride')) {
        const at = num(attr(change, 'ilvl'));
        const lvl = kid(change, 'lvl');
        if (lvl) levels.set(at, readLevel(lvl));
        const start = val(kid(change, 'startOverride'));
        if (start !== undefined) starts.set(at, num(start, 1));
      }
      this.lists.set(attr(el, 'numId') ?? '', { abstract, levels, starts });
    }
  }

  /** What a table style asks for in a cell at this place. */
  tableLook(tblPr: Element | undefined): (row: number, col: number, rows: number, cols: number) => TableLook {
    const chain = this.chain(val(kid(tblPr, 'tblStyle')) ?? 'TableNormal');
    const look = kid(tblPr, 'tblLook');
    const bits = parseInt(val(look) ?? '0', 16);
    const flag = (name: string, bit: number) => (attr(look, name) !== undefined ? isOn(attr(look, name)) : (bits & bit) !== 0);
    const on = {
      firstRow: flag('firstRow', 0x20),
      lastRow: flag('lastRow', 0x40),
      firstCol: flag('firstColumn', 0x80),
      lastCol: flag('lastColumn', 0x100),
      bands: !flag('noHBand', 0x200),
    };
    const read = (el: Element | undefined): TableLook => ({
      p: this.flat(kid(el, 'pPr')),
      r: this.flat(kid(el, 'rPr')),
      cell: this.flat(kid(el, 'tcPr')),
    });
    const parts = chain.map((s) => ({
      whole: read(s.el),
      some: new Map(kids(s.el, 'tblStylePr').map((el) => [attr(el, 'type') ?? '', read(el)])),
    }));
    return (row, col, rows, cols) => {
      const line = row - (on.firstRow ? 1 : 0);
      const wanted = [
        on.bands && line >= 0 ? (line % 2 ? 'band2Horz' : 'band1Horz') : '',
        on.lastCol && col === cols - 1 ? 'lastCol' : '',
        on.firstCol && col === 0 ? 'firstCol' : '',
        on.lastRow && row === rows - 1 ? 'lastRow' : '',
        on.firstRow && row === 0 ? 'firstRow' : '',
      ];
      const layers = [...parts.map((p) => p.whole), ...wanted.flatMap((w) => parts.flatMap((p) => p.some.get(w) ?? []))];
      return {
        p: merge(...layers.map((l) => l.p)),
        r: merge(...layers.map((l) => l.r)),
        cell: merge(...layers.map((l) => l.cell)),
      };
    };
  }

  tableProps(tblPr: Element | undefined): Props {
    return merge(...this.chain(val(kid(tblPr, 'tblStyle')) ?? 'TableNormal').map((s) => this.flat(kid(s.el, 'tblPr'))), this.flat(tblPr));
  }
}
