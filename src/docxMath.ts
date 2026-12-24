import { attr, find, kid, kids, val } from './docxStyle.js';
import type { Font, Measure, SetLine } from './office.js';

/** Something to paint. Coordinates are points, y grows downwards. */
export type Op =
  | { k: 'text'; line: SetLine; x: number; y: number; para?: number }
  | { k: 'rect'; x: number; y: number; w: number; h: number; color: string }
  | { k: 'path'; x: number; y: number; points: [number, number][]; line?: string; thick: number; fill?: string }
  | { k: 'image'; x: number; y: number; w: number; h: number; path: string; crop: number[]; turn: number; flip?: string; note: string };

/** A piece of a formula. Its paint sits around a baseline at y = 0. */
export interface MathBox {
  w: number;
  asc: number;
  desc: number;
  ops: Op[];
}

const FAMILY = '"Cambria Math", "STIX Two Math", "STIX Two Text", "Times New Roman", "Songti SC", SimSun, "Noto Serif CJK SC", serif';
const CHUNKS = /[A-Za-zα-ωΑ-Ω]+|[=<>≤≥≈≡≠∼∈∉⊂⊆→←↔⇒⇔∝]|[+−×÷±∙⋅·∗]|\s+|[^A-Za-zα-ωΑ-Ω=<>≤≥≈≡≠∼∈∉⊂⊆→←↔⇒⇔∝+−×÷±∙⋅·∗\s]+/g;
const RELATION = /^[=<>≤≥≈≡≠∼∈∉⊂⊆→←↔⇒⇔∝]$/;
const OPERATOR = /^[+−×÷±∙⋅·∗]$/;

export const shiftOps = (ops: Op[], dx: number, dy: number): Op[] => {
  for (const op of ops) {
    op.x += dx;
    op.y += dy;
  }
  return ops;
};

export const textOp = (text: string, font: Font, color: string, width: number, x = 0, y = 0): Op => ({
  k: 'text',
  x,
  y,
  line: { width, size: font.size, pieces: [{ text, font, color, x: 0, width }] },
});

export function mathMaker(measure: Measure, color: string) {
  const empty = (): MathBox => ({ w: 0, asc: 0, desc: 0, ops: [] });

  const word = (text: string, size: number, italic: boolean, bold = false): MathBox => {
    const font: Font = { family: FAMILY, size, italic, bold };
    const w = measure(text, font);
    return { w, asc: size * 0.8, desc: size * 0.24, ops: [textOp(text, font, color, w)] };
  };

  const row = (boxes: MathBox[], gap = 0): MathBox => {
    const out = empty();
    for (const b of boxes) {
      out.ops.push(...shiftOps(b.ops, out.w, 0));
      out.w += b.w + gap;
      out.asc = Math.max(out.asc, b.asc);
      out.desc = Math.max(out.desc, b.desc);
    }
    return out;
  };

  /** Put `top` and `low` above and below something, each centred. */
  const stack = (mid: MathBox, top: MathBox | null, low: MathBox | null, gap: number): MathBox => {
    const w = Math.max(mid.w, top?.w ?? 0, low?.w ?? 0);
    const out: MathBox = { w, asc: mid.asc, desc: mid.desc, ops: shiftOps(mid.ops, (w - mid.w) / 2, 0) };
    if (top) {
      out.ops.push(...shiftOps(top.ops, (w - top.w) / 2, -(mid.asc + gap + top.desc)));
      out.asc += gap + top.desc + top.asc;
    }
    if (low) {
      out.ops.push(...shiftOps(low.ops, (w - low.w) / 2, mid.desc + gap + low.asc));
      out.desc += gap + low.desc + low.asc;
    }
    return out;
  };

  const scripts = (base: MathBox, up: MathBox | null, down: MathBox | null, size: number): MathBox => {
    const rise = up ? Math.max(base.asc - size * 0.42, size * 0.36 + up.desc * 0.3) : 0;
    const drop = down ? Math.max(base.desc - size * 0.05, size * 0.2) : 0;
    const ops = [...base.ops];
    if (up) ops.push(...shiftOps(up.ops, base.w, -rise));
    if (down) ops.push(...shiftOps(down.ops, base.w, drop));
    return {
      w: base.w + Math.max(up?.w ?? 0, down?.w ?? 0) + size * 0.06,
      asc: Math.max(base.asc, up ? rise + up.asc : 0),
      desc: Math.max(base.desc, down ? drop + down.desc : 0),
      ops,
    };
  };

  const stroke = (points: [number, number][], size: number): Op => ({ k: 'path', x: 0, y: 0, points, line: color, thick: size * 0.055 });

  const fence = (mark: string, asc: number, desc: number, size: number): MathBox => {
    if (!mark) return empty();
    if (asc + desc < size * 1.5) return word(mark, size, false);
    const [t, b, m] = [-asc, desc, (desc - asc) / 2];
    const w = size * 0.32;
    const [l, r] = [size * 0.08, w - size * 0.04];
    const mirror = (pts: [number, number][]) => pts.map(([x, y]): [number, number] => [w - x, y]);
    const curve = Array.from({ length: 13 }, (_, i): [number, number] => {
      const a = (i / 12) * Math.PI;
      return [r - Math.sin(a) * (r - l), t + ((b - t) * (1 - Math.cos(a))) / 2];
    });
    const brace: [number, number][] = [[r, t], [w / 2, t + size * 0.12], [w / 2, m - size * 0.14], [l, m], [w / 2, m + size * 0.14], [w / 2, b - size * 0.12], [r, b]];
    const shapes: Record<string, [number, number][]> = {
      '(': curve,
      ')': mirror(curve),
      '[': [[r, t], [l, t], [l, b], [r, b]],
      ']': mirror([[r, t], [l, t], [l, b], [r, b]]),
      '{': brace,
      '}': mirror(brace),
      '|': [[w / 2, t], [w / 2, b]],
      '⌊': [[l, t], [l, b], [r, b]],
      '⌋': mirror([[l, t], [l, b], [r, b]]),
      '⌈': [[r, t], [l, t], [l, b]],
      '⌉': mirror([[r, t], [l, t], [l, b]]),
      '〈': [[r, t], [l, m], [r, b]],
      '〉': [[l, t], [r, m], [l, b]],
    };
    const same: Record<string, string> = { '⟨': '〈', '⟩': '〉', '∣': '|' };
    const points = shapes[same[mark] ?? mark];
    if (mark === '‖')
      return { w, asc, desc, ops: [stroke([[w * 0.35, t], [w * 0.35, b]], size), stroke([[w * 0.65, t], [w * 0.65, b]], size)] };
    return points ? { w, asc, desc, ops: [stroke(points, size)] } : word(mark, size, false);
  };

  const run = (el: Element, size: number): MathBox => {
    const mathStyle = val(kid(el, 'rPr', 'sty'));
    const upright = mathStyle === 'p' || mathStyle === 'b' || kid(el, 'rPr', 'nor') !== undefined;
    const bold = mathStyle === 'b' || mathStyle === 'bi';
    const text = kids(el, 't').map((t) => t.textContent ?? '').join('').replace(/-/g, '−').replace(/\*/g, '∗');
    const boxes = (text.match(CHUNKS) ?? []).map((part) => {
      const letters = /^[A-Za-zα-ω]/.test(part);
      const b = word(part.trim() ? part : ' ', size, letters && !upright, bold);
      const pad = RELATION.test(part) ? 0.26 : OPERATOR.test(part) ? 0.18 : 0;
      shiftOps(b.ops, pad * size, 0);
      b.w += pad * size * 2;
      return b;
    });
    return row(boxes);
  };

  const inside = (el: Element | undefined, size: number, big: boolean): MathBox =>
    row(kids(el).filter((c) => !/Pr$/.test(c.localName)).map((c) => box(c, size, big)));

  const small = (size: number) => Math.max(5, size * 0.7);

  const box = (el: Element, size: number, big: boolean): MathBox => {
    const part = (name: string, s = size, b = big) => inside(kid(el, name), s, b);
    const props = kid(el, `${el.localName}Pr`);
    const option = (name: string) => (kid(props, name) ? (val(kid(props, name)) ?? '') : undefined);
    const hidden = (name: string) => option(name) !== undefined && !/^(0|off|false)$/.test(option(name)!);
    const axis = size * 0.27;
    switch (el.localName) {
      case 'r':
        return run(el, size);
      case 'f': {
        const kind = option('type');
        if (kind === 'lin' || kind === 'skw') return row([part('num'), word('/', size, false), part('den')]);
        const s = big ? size : size * 0.78;
        const [top, low] = [part('num', s, false), part('den', s, false)];
        const w = Math.max(top.w, low.w) + size * 0.24;
        const gap = size * 0.1;
        const ops = [
          ...shiftOps(top.ops, (w - top.w) / 2, -(axis + gap + top.desc)),
          ...shiftOps(low.ops, (w - low.w) / 2, -axis + gap + low.asc),
        ];
        if (kind !== 'noBar') ops.push({ k: 'rect', x: size * 0.04, y: -axis - size * 0.025, w: w - size * 0.08, h: size * 0.05, color });
        return { w, asc: axis + gap + top.desc + top.asc, desc: gap + low.asc + low.desc - axis, ops };
      }
      case 'sSup':
        return scripts(part('e'), part('sup', small(size), false), null, size);
      case 'sSub':
        return scripts(part('e'), null, part('sub', small(size), false), size);
      case 'sSubSup':
        return scripts(part('e'), part('sup', small(size), false), part('sub', small(size), false), size);
      case 'sPre':
        return row([scripts(empty(), part('sup', small(size), false), part('sub', small(size), false), size), part('e')]);
      case 'rad': {
        const e = part('e');
        const degree = hidden('degHide') ? empty() : part('deg', size * 0.55, false);
        const lead = Math.max(size * 0.55, degree.w + size * 0.3);
        const top = e.asc + size * 0.1;
        const points: [number, number][] = [
          [lead - size * 0.5, -size * 0.3], [lead - size * 0.38, -size * 0.38], [lead - size * 0.2, e.desc], [lead, -top], [lead + e.w + size * 0.08, -top],
        ];
        return {
          w: lead + e.w + size * 0.12,
          asc: top + size * 0.08,
          desc: e.desc,
          ops: [...shiftOps(degree.ops, 0, -size * 0.45), stroke(points, size), ...shiftOps(e.ops, lead + size * 0.04, 0)],
        };
      }
      case 'nary': {
        const mark = option('chr') || '∫';
        const s = big ? size * 1.5 : size * 1.15;
        const op = word(mark, s, false);
        shiftOps(op.ops, 0, (s - size) * 0.3);
        op.desc += (s - size) * 0.2;
        const up = hidden('supHide') ? null : part('sup', small(size), false);
        const down = hidden('subHide') ? null : part('sub', small(size), false);
        const over = option('limLoc') ? option('limLoc') === 'undOvr' : !/[∫∬∭∮]/.test(mark);
        const head = over && big ? stack(op, up, down, size * 0.04) : scripts(op, up, down, size);
        return row([head, { ...empty(), w: size * 0.12 }, part('e')]);
      }
      case 'd': {
        const items = kids(el, 'e').map((e) => inside(e, size, big));
        const asc = Math.max(size * 0.8, ...items.map((i) => i.asc));
        const desc = Math.max(size * 0.24, ...items.map((i) => i.desc));
        const between = option('sepChr') ?? '|';
        const middle = items.flatMap((item, i) => (i ? [fence(between, asc, desc, size), item] : [item]));
        return row([fence(option('begChr') ?? '(', asc, desc, size), ...middle, fence(option('endChr') ?? ')', asc, desc, size)]);
      }
      case 'func':
        return row([part('fName'), { ...empty(), w: size * 0.16 }, part('e')]);
      case 'limLow':
        return stack(part('e'), null, part('lim', small(size), false), size * 0.02);
      case 'limUpp':
        return stack(part('e'), part('lim', small(size), false), null, size * 0.02);
      case 'groupChr': {
        const mark = word(option('chr') || '⏟', size, false);
        return option('pos') === 'top' ? stack(part('e'), mark, null, 0) : stack(part('e'), null, mark, 0);
      }
      case 'bar': {
        const e = part('e');
        const y = option('pos') === 'top' ? -e.asc : e.desc;
        e.ops.push({ k: 'rect', x: 0, y, w: e.w, h: size * 0.05, color });
        return { ...e, asc: e.asc + size * 0.1, desc: e.desc + size * 0.1 };
      }
      case 'acc': {
        const e = part('e');
        const mark = option('chr') || '\u0302';
        const y = -e.asc + size * 0.02;
        if (/[\u0304\u0305\u00af]/.test(mark)) e.ops.push({ k: 'rect', x: 0, y, w: e.w, h: size * 0.05, color });
        else if (mark === '\u20d7') {
          const tip = e.w;
          e.ops.push(stroke([[0, y], [tip, y], [tip - size * 0.12, y - size * 0.08]], size), stroke([[tip, y], [tip - size * 0.12, y + size * 0.08]], size));
        } else {
          const above: Record<string, string> = { '\u0302': '^', '\u0303': '~', '\u0307': '˙', '\u0308': '¨', '\u030c': 'ˇ' };
          const m = word(above[mark] ?? mark, size, false);
          e.ops.push(...shiftOps(m.ops, (e.w - m.w) / 2, -size * 0.2));
        }
        return { ...e, asc: e.asc + size * 0.16 };
      }
      case 'm':
      case 'eqArr': {
        const rows = el.localName === 'm' ? kids(el, 'mr').map((r) => kids(r, 'e')) : kids(el, 'e').map((e) => [e]);
        const cells = rows.map((r) => r.map((e) => inside(e, size, false)));
        const count = Math.max(0, ...cells.map((r) => r.length));
        const widths = Array.from({ length: count }, (_, i) => Math.max(0, ...cells.map((r) => r[i]?.w ?? 0)));
        const heights = cells.map((r) => ({ asc: Math.max(size * 0.8, ...r.map((c) => c.asc)), desc: Math.max(size * 0.24, ...r.map((c) => c.desc)) }));
        const gap = size * 0.2;
        const total = heights.reduce((s, h) => s + h.asc + h.desc + gap, -gap);
        const ops: Op[] = [];
        let y = -axis - total / 2;
        cells.forEach((r, i) => {
          let x = 0;
          r.forEach((c, j) => {
            ops.push(...shiftOps(c.ops, x + (el.localName === 'm' ? (widths[j] - c.w) / 2 : 0), y + heights[i].asc));
            x += widths[j] + size * 0.8;
          });
          y += heights[i].asc + heights[i].desc + gap;
        });
        const w = widths.reduce((s, x) => s + x + size * 0.8, -size * 0.8);
        return { w: Math.max(0, w), asc: total / 2 + axis, desc: total / 2 - axis, ops };
      }
      default:
        if (/Pr$/.test(el.localName)) return empty();
        return inside(el, size, big);
    }
  };

  /** One box per top-level part, so that a long formula can move on to the next line. */
  return (el: Element, size: number, big: boolean): MathBox[] =>
    kids(el).flatMap((c) => {
      try {
        const own = find(c, 'sz');
        return /Pr$/.test(c.localName) ? [] : [box(c, own ? Number(attr(own, 'val')) / 2 || size : size, big)];
      } catch {
        return [word(c.textContent ?? '', size, false)];
      }
    });
}
