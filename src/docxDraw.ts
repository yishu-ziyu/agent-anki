import { attr, find, isOn, kid, kids, num, twips, type Styles } from './docxStyle.js';
import { shiftOps, type Op } from './docxMath.js';

export interface Place {
  /** What the offset or alignment is measured from. */
  from: string;
  offset: number;
  align?: string;
}

/** A picture, drawing or text box. `ops` start at its own top left corner. */
export interface Drawing {
  w: number;
  h: number;
  ops: Op[];
  float?: { x: Place; y: Place; wrap: 'none' | 'side' | 'block'; behind: boolean; gap: number };
}

export interface DrawContext {
  styles: Styles;
  links: Map<string, string>;
  /** The paint of an old Windows drawing, or null when it holds more than text and lines. */
  vector(path: string, w: number, h: number): Op[] | null;
  /** Lay out the text of a text box; returns its paint and height. */
  story(content: Element, width: number): { ops: Op[]; h: number };
}

const EMU = 12700;
const emu = (s: string | undefined) => num(s) / EMU;
const NAMES: Record<string, string> = { chart: '图表', relIds: '图示', oleObject: '嵌入对象' };

export function noteBox(w: number, h: number, note: string): Op {
  return { k: 'image', x: 0, y: 0, w, h, path: '', crop: [0, 0, 0, 0], turn: 0, note };
}

const outline = (kind: string, w: number, h: number): [number, number][] => {
  if (/ellipse|connector$/i.test(kind) && !/Connector\d/.test(kind))
    return Array.from({ length: 40 }, (_, i) => {
      const a = (i / 40) * Math.PI * 2;
      return [w / 2 + (Math.cos(a) * w) / 2, h / 2 + (Math.sin(a) * h) / 2];
    });
  if (/diamond|decision/i.test(kind)) return [[w / 2, 0], [w, h / 2], [w / 2, h], [0, h / 2]];
  if (/triangle/i.test(kind)) return [[w / 2, 0], [w, h], [0, h]];
  if (/^(right|left|leftRight|notchedRight)Arrow$/i.test(kind)) {
    const tip = Math.min(w / 2, h / 2);
    const right: [number, number][] = [[0, h / 4], [w - tip, h / 4], [w - tip, 0], [w, h / 2], [w - tip, h], [w - tip, h * 0.75], [0, h * 0.75]];
    return /^left/i.test(kind) ? right.map(([x, y]) => [w - x, y]) : right;
  }
  if (/^(up|down)Arrow$/i.test(kind))
    return outline('rightArrow', h, w).map(([x, y]) => (/^down/i.test(kind) ? [y, x] : [y, h - x]));
  if (/parallelogram|inputOutput/i.test(kind)) return [[w * 0.2, 0], [w, 0], [w * 0.8, h], [0, h]];
  if (/round|terminator/i.test(kind)) {
    const r = Math.min(w, h) * (/terminator/i.test(kind) ? 0.5 : 0.16);
    const corner = (cx: number, cy: number, from: number): [number, number][] =>
      [0, 1, 2, 3, 4].map((i) => [cx + r * Math.cos(from + (i * Math.PI) / 8), cy + r * Math.sin(from + (i * Math.PI) / 8)]);
    return [...corner(w - r, r, -Math.PI / 2), ...corner(w - r, h - r, 0), ...corner(r, h - r, Math.PI / 2), ...corner(r, r, Math.PI)];
  }
  return [[0, 0], [w, 0], [w, h], [0, h]];
};

function segment(w: number, h: number, flipX: boolean, flipY: boolean, color: string, thick: number, tip: boolean, tail: boolean): Op[] {
  const a: [number, number] = [flipX ? w : 0, flipY ? h : 0];
  const b: [number, number] = [flipX ? 0 : w, flipY ? 0 : h];
  const ops: Op[] = [{ k: 'path', x: 0, y: 0, points: [a, b], line: color, thick }];
  const angle = Math.atan2(b[1] - a[1], b[0] - a[0]);
  const head = ([x, y]: [number, number], at: number): Op => {
    const size = 4 + thick * 2;
    const side = (turn: number): [number, number] => [x - size * Math.cos(at + turn), y - size * Math.sin(at + turn)];
    return { k: 'path', x: 0, y: 0, points: [[x, y], side(0.4), side(-0.4)], fill: color, thick: 0 };
  };
  if (tip) ops.push(head(b, angle));
  if (tail) ops.push(head(a, angle + Math.PI));
  return ops;
}

function picture(el: Element, w: number, h: number, ctx: DrawContext): Op[] {
  const blip = find(el, 'blip');
  const path = ctx.links.get(attr(blip, 'embed') ?? attr(blip, 'link') ?? '') ?? '';
  const vector = ctx.vector(path, w, h);
  if (vector) return vector;
  const rect = find(el, 'srcRect');
  const crop = ['l', 't', 'r', 'b'].map((side) => num(attr(rect, side)) / 100000);
  const xfrm = kid(el, 'spPr', 'xfrm');
  const turn = (num(attr(xfrm, 'rot')) / 60000) * (Math.PI / 180);
  const flip = (isOn(attr(xfrm, 'flipH')) ? 'h' : '') + (isOn(attr(xfrm, 'flipV')) ? 'v' : '');
  return [{ ...noteBox(w, h, '图片'), path, crop, turn, flip } as Op];
}

function shape(el: Element, w: number, h: number, ctx: DrawContext): Op[] {
  const props = kid(el, 'spPr');
  const kind = attr(kid(props, 'prstGeom'), 'prst') ?? (kid(props, 'custGeom') ? 'custom' : 'rect');
  const ln = kid(props, 'ln');
  const styleLine = kid(el, 'style', 'lnRef');
  const styleFill = kid(el, 'style', 'fillRef');
  const line = kid(ln, 'noFill')
    ? undefined
    : (ctx.styles.drawColor(kid(ln, 'solidFill')) ?? (ln || num(attr(styleLine, 'idx')) ? (ctx.styles.drawColor(styleLine) ?? '#000000') : undefined));
  const fill = kid(props, 'noFill')
    ? undefined
    : (ctx.styles.drawColor(kid(props, 'solidFill')) ?? (num(attr(styleFill, 'idx')) ? ctx.styles.drawColor(styleFill) : undefined));
  const thick = attr(ln, 'w') ? emu(attr(ln, 'w')) : 0.75;
  const xfrm = kid(props, 'xfrm');
  const ops: Op[] = [];
  if (/^line$|straightConnector|bentConnector|curvedConnector/.test(kind)) {
    const arrow = (end: string) => !/^(none)?$/.test(attr(kid(ln, end), 'type') ?? '');
    ops.push(...segment(w, h, isOn(attr(xfrm, 'flipH')), isOn(attr(xfrm, 'flipV')), line ?? '#000000', thick, arrow('tailEnd'), arrow('headEnd')));
  } else if (kind !== 'custom' && (line || fill)) {
    const points = outline(kind, w, h);
    ops.push({ k: 'path', x: 0, y: 0, points: [...points, points[0]], line, thick, fill });
  }
  const turn = (num(attr(xfrm, 'rot')) / 60000) * (Math.PI / 180);
  if (turn)
    for (const op of ops)
      if (op.k === 'path')
        op.points = op.points.map(([x, y]) => [
          w / 2 + (x - w / 2) * Math.cos(turn) - (y - h / 2) * Math.sin(turn),
          h / 2 + (x - w / 2) * Math.sin(turn) + (y - h / 2) * Math.cos(turn),
        ]);
  const content = kid(el, 'txbx', 'txbxContent');
  if (content) ops.push(...boxText(content, w, h, ctx, kid(el, 'bodyPr')));
  return ops;
}

function boxText(content: Element, w: number, h: number, ctx: DrawContext, body?: Element): Op[] {
  const inset = (side: string, usual: number) => (attr(body, side) === undefined ? usual : emu(attr(body, side)));
  const [l, t, r, b] = [inset('lIns', 7.2), inset('tIns', 3.6), inset('rIns', 7.2), inset('bIns', 3.6)];
  const text = ctx.story(content, Math.max(12, w - l - r));
  const spare = h - t - b - text.h;
  const anchor = attr(body, 'anchor');
  return shiftOps(text.ops, l, t + Math.max(0, anchor === 'ctr' ? spare / 2 : anchor === 'b' ? spare : 0));
}

function group(el: Element, w: number, h: number, ctx: DrawContext): Op[] {
  const xfrm = kid(el, 'grpSpPr', 'xfrm');
  const size = kid(xfrm, 'chExt') ?? kid(xfrm, 'ext');
  const origin = kid(xfrm, 'chOff');
  const sx = size && num(attr(size, 'cx')) ? w / num(attr(size, 'cx')) : 1 / EMU;
  const sy = size && num(attr(size, 'cy')) ? h / num(attr(size, 'cy')) : 1 / EMU;
  const ops: Op[] = [];
  for (const c of kids(el)) {
    const at = kid(c, c.localName === 'grpSp' ? 'grpSpPr' : 'spPr', 'xfrm') ?? kid(c, 'xfrm');
    if (!at || /Pr$/.test(c.localName)) continue;
    const cw = num(attr(kid(at, 'ext'), 'cx')) * sx;
    const ch = num(attr(kid(at, 'ext'), 'cy')) * sy;
    const x = (num(attr(kid(at, 'off'), 'x')) - num(attr(origin, 'x'))) * sx;
    const y = (num(attr(kid(at, 'off'), 'y')) - num(attr(origin, 'y'))) * sy;
    ops.push(...shiftOps(content(c, cw, ch, ctx), x, y));
  }
  return ops;
}

function content(el: Element, w: number, h: number, ctx: DrawContext): Op[] {
  try {
    if (el.localName === 'pic') return picture(el, w, h, ctx);
    if (el.localName === 'wsp' || el.localName === 'cxnSp') return shape(el, w, h, ctx);
    if (/^(wgp|grpSp|wpc)$/.test(el.localName)) return group(el, w, h, ctx);
  } catch {
    // A broken drawing still leaves its place on the page.
  }
  return [noteBox(w, h, NAMES[el.localName] ?? '图片')];
}

/** `<w:drawing>`: a picture or shape, in the text or anchored to the page. */
export function drawing(el: Element, ctx: DrawContext): Drawing | undefined {
  const frame = kid(el, 'inline') ?? kid(el, 'anchor');
  const data = find(frame, 'graphicData');
  if (!frame || !data) return undefined;
  const w = emu(attr(kid(frame, 'extent'), 'cx'));
  const h = emu(attr(kid(frame, 'extent'), 'cy'));
  if (isOn(attr(kid(frame, 'docPr'), 'hidden'))) return undefined;
  const ops = kids(data).slice(0, 1).flatMap((c) => content(c, w, h, ctx));
  if (frame.localName === 'inline') return { w, h, ops };
  const place = (name: string): Place => {
    const p = kid(frame, name);
    return { from: attr(p, 'relativeFrom') ?? 'column', offset: emu(kid(p, 'posOffset')?.textContent ?? '0'), align: kid(p, 'align')?.textContent?.trim() };
  };
  const wrap = kid(frame, 'wrapTopAndBottom') ? 'block' : kid(frame, 'wrapSquare') || kid(frame, 'wrapTight') || kid(frame, 'wrapThrough') ? 'side' : 'none';
  return {
    w,
    h,
    ops,
    float: { x: place('positionH'), y: place('positionV'), wrap, behind: isOn(attr(frame, 'behindDoc')), gap: Math.max(4, emu(attr(frame, 'distR'))) },
  };
}

const length = (s: string | undefined) => {
  const n = num(s);
  const unit = /[a-z]+$/.exec(s?.trim() ?? '')?.[0];
  return n * ({ in: 72, cm: 28.35, mm: 2.835, px: 0.75 }[unit ?? ''] ?? 1);
};

const cssColor = (s: string | undefined, usual: string) => {
  const hex = /#[\da-f]{6}|#[\da-f]{3}/i.exec(s ?? '')?.[0];
  return hex ?? (s && /^[a-z]+$/i.test(s) && !/window/i.test(s) ? s : usual);
};

/** `<w:pict>` and `<w:object>`: the older drawing format, also used around equations from equation editors. */
export function oldDrawing(el: Element, ctx: DrawContext): Drawing | undefined {
  const note = el.localName === 'object' ? (/equation|mathtype/i.test(attr(find(el, 'OLEObject'), 'ProgID') ?? '') ? '公式' : '嵌入对象') : '图片';
  const styleOf = (s: Element) =>
    new Map((attr(s, 'style') ?? '').split(';').map((p) => p.split(':').map((x) => x.trim()) as [string, string]));

  const paint = (s: Element, w: number, h: number): Op[] => {
    if (s.localName === 'group') {
      const style = (k: Element) => styleOf(k);
      const [ox, oy] = (attr(s, 'coordorigin') ?? '0,0').split(',').map(Number);
      const [cw, ch] = (attr(s, 'coordsize') ?? '1000,1000').split(',').map(Number);
      return kids(s).flatMap((k) => {
        if (!/^(shape|rect|roundrect|oval|line|group)$/.test(k.localName)) return [];
        const st = style(k);
        const [kw, kh] = [(num(st.get('width')) * w) / cw, (num(st.get('height')) * h) / ch];
        return shiftOps(paint(k, kw, kh), ((num(st.get('left')) - (ox || 0)) * w) / cw, ((num(st.get('top')) - (oy || 0)) * h) / ch);
      });
    }
    const image = kid(s, 'imagedata');
    if (image) {
      const path = ctx.links.get(attr(image, 'id') ?? '') ?? '';
      return ctx.vector(path, w, h) ?? [{ ...noteBox(w, h, note), path } as Op];
    }
    const stroked = !/^f/.test(attr(s, 'stroked') ?? 't');
    const filled = !/^f/.test(attr(s, 'filled') ?? 't');
    const color = cssColor(attr(s, 'strokecolor'), '#000000');
    const thick = length(attr(s, 'strokeweight')) || 0.75;
    const ops: Op[] = [];
    if (s.localName !== 'shape' || kid(s, 'textbox')) {
      const kind = { oval: 'ellipse', roundrect: 'round' }[s.localName] ?? 'rect';
      const points = outline(kind, w, h);
      ops.push({ k: 'path', x: 0, y: 0, points: [...points, points[0]], line: stroked ? color : undefined, thick, fill: filled ? cssColor(attr(s, 'fillcolor'), '#ffffff') : undefined });
    }
    const text = kid(s, 'textbox', 'txbxContent');
    if (text) ops.push(...boxText(text, w, h, ctx));
    return ops;
  };

  for (const s of kids(el)) {
    if (!/^(shape|rect|roundrect|oval|line|group)$/.test(s.localName)) continue;
    const style = styleOf(s);
    if (s.localName === 'line') {
      const [x1, y1] = (attr(s, 'from') ?? '0,0').split(',').map(length);
      const [x2, y2] = (attr(s, 'to') ?? '0,0').split(',').map(length);
      const [w, h] = [Math.abs(x2 - x1), Math.abs(y2 - y1)];
      const ops = segment(w, h, x2 < x1, y2 < y1, cssColor(attr(s, 'strokecolor'), '#000000'), length(attr(s, 'strokeweight')) || 0.75, !!attr(kid(s, 'stroke'), 'endarrow'), false);
      return { w, h, ops, float: { x: { from: 'column', offset: Math.min(x1, x2) }, y: { from: 'paragraph', offset: Math.min(y1, y2) }, wrap: 'none', behind: false, gap: 0 } };
    }
    if (isOn(attr(s, 'hr')?.replace(/^t$/, '1')))
      return { w: 1e4, h: 1.5, ops: [{ k: 'rect', x: 0, y: 0, w: 1e4, h: 0.75, color: cssColor(attr(s, 'fillcolor'), '#a0a0a0') }] };
    const w = length(style.get('width'));
    const h = length(style.get('height'));
    if (!w || !h) continue;
    const ops = paint(s, w, h);
    if (style.get('position') !== 'absolute') return { w, h, ops };
    const from = (key: string, usual: string) => (style.get(key) ?? usual).replace('text', usual).replace(/-area$/, '');
    const wrapKind = attr(kid(s, 'wrap'), 'type');
    return {
      w,
      h,
      ops,
      float: {
        x: { from: from('mso-position-horizontal-relative', 'column'), offset: length(style.get('margin-left')), align: style.get('mso-position-horizontal')?.replace('absolute', '') || undefined },
        y: { from: from('mso-position-vertical-relative', 'paragraph'), offset: length(style.get('margin-top')), align: style.get('mso-position-vertical')?.replace('absolute', '') || undefined },
        wrap: wrapKind === 'topAndBottom' ? 'block' : wrapKind ? 'side' : 'none',
        behind: num(style.get('z-index')) < 0,
        gap: 7,
      },
    };
  }
  if (el.localName === 'object') {
    const [w, h] = [twips(attr(el, 'dxaOrig')), twips(attr(el, 'dyaOrig'))];
    return { w: w || 60, h: h || 20, ops: [noteBox(w || 60, h || 20, note)] };
  }
  return undefined;
}

