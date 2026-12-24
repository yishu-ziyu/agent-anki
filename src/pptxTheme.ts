import type { OfficeFile } from './office.js';
import { kid, kids } from './pptxShape.js';

/** One XML part of the deck, with the pictures and parts it points at. */
export interface Part {
  path: string;
  root: Element;
  links: Map<string, string>;
}

export function openPart(file: OfficeFile, path: string): Part {
  return { path, root: file.xml(path).documentElement, links: file.links(path) };
}

export interface Color {
  r: number;
  g: number;
  b: number;
  a: number;
}

export const css = ({ r, g, b, a }: Color) =>
  `rgba(${[r, g, b].map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255)).join(',')},${a})`;

const hex = (v: string): Color => ({
  r: parseInt(v.slice(0, 2), 16) / 255,
  g: parseInt(v.slice(2, 4), 16) / 255,
  b: parseInt(v.slice(4, 6), 16) / 255,
  a: 1,
});

const NAMED: Record<string, string> = {
  black: '000000', white: 'FFFFFF', red: 'FF0000', green: '008000', blue: '0000FF', yellow: 'FFFF00', cyan: '00FFFF',
  magenta: 'FF00FF', gray: '808080', grey: '808080', dkGray: 'A9A9A9', ltGray: 'D3D3D3', orange: 'FFA500', purple: '800080',
  brown: 'A52A2A', navy: '000080', maroon: '800000', teal: '008080', lime: '00FF00', silver: 'C0C0C0', pink: 'FFC0CB', gold: 'FFD700',
};

function toHsl({ r, g, b }: Color): [number, number, number] {
  const [max, min] = [Math.max(r, g, b), Math.min(r, g, b)];
  const l = (max + min) / 2;
  const d = max - min;
  if (!d) return [0, 0, l];
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h / 6, s, l];
}

function fromHsl(h: number, s: number, l: number, a: number): Color {
  const k = s * Math.min(l, 1 - l);
  const f = (n: number) => {
    const m = (n + h * 12) % 12;
    return l - k * Math.max(-1, Math.min(m - 3, 9 - m, 1));
  };
  return { r: f(0), g: f(8), b: f(4), a };
}

const toLinear = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const toScreen = (v: number) => (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055);
const clamp = (v: number) => Math.min(1, Math.max(0, v));

function adjust(color: Color, mods: Element[]): Color {
  let c = color;
  for (const mod of mods) {
    const v = Number(mod.getAttribute('val')) / 100000;
    const each = (f: (x: number) => number) => ({ r: f(c.r), g: f(c.g), b: f(c.b), a: c.a });
    const hsl = (f: (h: number, s: number, l: number) => [number, number, number]) => {
      const [h, s, l] = f(...toHsl(c));
      return fromHsl(((h % 1) + 1) % 1, clamp(s), clamp(l), c.a);
    };
    switch (mod.localName) {
      case 'alpha': c = { ...c, a: v }; break;
      case 'alphaMod': c = { ...c, a: c.a * v }; break;
      case 'lumMod': c = hsl((h, s, l) => [h, s, l * v]); break;
      case 'lumOff': c = hsl((h, s, l) => [h, s, l + v]); break;
      case 'satMod': c = hsl((h, s, l) => [h, s * v, l]); break;
      case 'satOff': c = hsl((h, s, l) => [h, s + v, l]); break;
      case 'hueOff': c = hsl((h, s, l) => [h + (v * 100000) / 21600000, s, l]); break;
      case 'tint': c = each((x) => toScreen(toLinear(x) * v + 1 - v)); break;
      case 'shade': c = each((x) => toScreen(toLinear(x) * v)); break;
      case 'inv': c = each((x) => 1 - x); break;
      case 'gray': c = each(() => c.r * 0.3 + c.g * 0.59 + c.b * 0.11); break;
    }
  }
  return c;
}

export type Fill =
  | { kind: 'none' }
  | { kind: 'solid'; color: Color }
  | { kind: 'gradient'; stops: [number, Color][]; angle: number; round: boolean }
  | { kind: 'picture'; el: Element; part: Part };

const FILLS = ['noFill', 'solidFill', 'gradFill', 'blipFill', 'pattFill', 'grpFill'];

/** Colours, fonts and ready-made fills that a slide takes from its theme. */
export class Theme {
  private readonly colors = new Map<string, Element>();
  private readonly map = new Map<string, string>();
  private readonly fonts: Element | null;
  private readonly formats: Element | null;

  constructor(
    readonly part: Part | null,
    maps: (Element | null)[]
  ) {
    const elements = kid(part?.root, 'themeElements');
    for (const c of kids(kid(elements, 'clrScheme'))) this.colors.set(c.localName, c);
    this.fonts = kid(elements, 'fontScheme');
    this.formats = kid(elements, 'fmtScheme');
    for (const el of maps) for (const a of Array.from(el?.attributes ?? [])) this.map.set(a.name, a.value);
  }

  /** The colour written inside `el`. `self` is what "phClr" stands for. */
  color(el: Element | null | undefined, self?: Color): Color | undefined {
    for (const c of kids(el)) {
      const val = c.getAttribute('val') ?? '';
      let base: Color | undefined;
      if (c.localName === 'srgbClr') base = hex(val);
      else if (c.localName === 'sysClr') base = hex(c.getAttribute('lastClr') ?? (val === 'window' ? 'FFFFFF' : '000000'));
      else if (c.localName === 'prstClr') base = hex(NAMED[val] ?? NAMED[val.replace(/^(dk|dark|lt|light|med|medium)/, '').toLowerCase()] ?? '808080');
      else if (c.localName === 'schemeClr') base = val === 'phClr' ? self : this.named(val);
      else if (c.localName === 'scrgbClr') {
        const part = (name: string) => toScreen(clamp(Number(c.getAttribute(name)) / 100000));
        base = { r: part('r'), g: part('g'), b: part('b'), a: 1 };
      } else if (c.localName === 'hslClr')
        base = fromHsl(Number(c.getAttribute('hue')) / 21600000, Number(c.getAttribute('sat')) / 100000, Number(c.getAttribute('lum')) / 100000, 1);
      if (base) return adjust(base, kids(c));
    }
    return undefined;
  }

  /** A theme colour by name, after the slide's own renaming ("tx1" is usually "dk1"). */
  named(name: string): Color | undefined {
    return this.color(this.colors.get(this.map.get(name) ?? name));
  }

  /** The fill written directly inside `el`, or undefined when it says nothing about filling. */
  fill(el: Element | null | undefined, part: Part, self?: Color, group?: Fill): Fill | undefined {
    const found = el && FILLS.includes(el.localName) ? el : kid(el, ...FILLS);
    if (!found) return undefined;
    switch (found.localName) {
      case 'noFill':
        return { kind: 'none' };
      case 'grpFill':
        return group ?? { kind: 'none' };
      case 'blipFill':
        return { kind: 'picture', el: found, part };
      case 'pattFill': {
        const [fg, bg] = [this.color(kid(found, 'fgClr'), self), this.color(kid(found, 'bgClr'), self)];
        if (!fg || !bg) return { kind: 'solid', color: fg ?? bg ?? hex('D9D9D9') };
        const mix = (a: number, b: number) => a * 0.35 + b * 0.65;
        return { kind: 'solid', color: { r: mix(fg.r, bg.r), g: mix(fg.g, bg.g), b: mix(fg.b, bg.b), a: 1 } };
      }
      case 'gradFill': {
        const stops = kids(kid(found, 'gsLst'), 'gs')
          .flatMap((gs): [number, Color][] => {
            const color = this.color(gs, self);
            return color ? [[clamp(Number(gs.getAttribute('pos')) / 100000), color]] : [];
          })
          .sort((a, b) => a[0] - b[0]);
        if (!stops.length) return undefined;
        return { kind: 'gradient', stops, angle: Number(kid(found, 'lin')?.getAttribute('ang') ?? 0) / 60000, round: kid(found, 'path') !== null };
      }
      default: {
        const color = this.color(found, self);
        return color && { kind: 'solid', color };
      }
    }
  }

  /** A fill picked by number from the theme, as `fillRef` and `bgRef` do. */
  styleFill(ref: Element | null): Fill | undefined {
    const idx = Number(ref?.getAttribute('idx') ?? 0);
    if (!ref || !this.part || !idx || idx === 1000) return undefined;
    const list = idx > 1000 ? kids(kid(this.formats, 'bgFillStyleLst'))[idx - 1001] : kids(kid(this.formats, 'fillStyleLst'))[idx - 1];
    return this.fill(list, this.part, this.color(ref));
  }

  styleLine(ref: Element | null): Element | undefined {
    const idx = Number(ref?.getAttribute('idx') ?? 0);
    return idx ? kids(kid(this.formats, 'lnStyleLst'), 'ln')[idx - 1] : undefined;
  }

  /** Turn "+mn-ea" and friends into the font the theme means. */
  font(name: string | null | undefined): string | undefined {
    const ref = /^\+(mj|mn)-(lt|ea|cs)$/.exec(name ?? '');
    if (!ref) return name || undefined;
    const set = kid(this.fonts, ref[1] === 'mj' ? 'majorFont' : 'minorFont');
    const named = kid(set, { lt: 'latin', ea: 'ea', cs: 'cs' }[ref[2]]!)?.getAttribute('typeface');
    if (named) return named;
    if (ref[2] !== 'ea') return undefined;
    return kids(set, 'font').find((f) => f.getAttribute('script') === 'Hans')?.getAttribute('typeface') ?? undefined;
  }
}
