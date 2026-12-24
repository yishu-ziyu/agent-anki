/** Outlines of PowerPoint shapes, in points, relative to the shape's own top left corner. */

export type Step =
  | ['M' | 'L', number, number]
  | ['C', number, number, number, number, number, number]
  | ['Z'];

export interface Outline {
  steps: Step[];
  fill: boolean;
  stroke: boolean;
}

export interface Shape {
  outlines: Outline[];
  /** Where text goes: left, top, right, bottom. */
  text: [number, number, number, number];
}

/** Direct child by local name. */
export function kid(el: Element | null | undefined, ...names: string[]): Element | null {
  for (let n = el?.firstChild; n; n = n.nextSibling)
    if (n.nodeType === 1 && names.includes((n as Element).localName)) return n as Element;
  return null;
}

export function kids(el: Element | null | undefined, ...names: string[]): Element[] {
  const out: Element[] = [];
  for (let n = el?.firstChild; n; n = n.nextSibling)
    if (n.nodeType === 1 && (!names.length || names.includes((n as Element).localName))) out.push(n as Element);
  return out;
}

const DEG = Math.PI / 180;
const near0 = (v: number) => Math.abs(v) < 1e-6;

/** An elliptical arc as curves. Office angles are measured on the drawn ellipse, not on the circle behind it. */
function arc(cx: number, cy: number, rx: number, ry: number, from: number, sweep: number): Step[] {
  const onCircle = (deg: number) => {
    const turns = Math.round(deg / 360);
    const a = (deg - turns * 360) * DEG;
    return Math.atan2(Math.sin(a) * rx, Math.cos(a) * ry) + turns * 2 * Math.PI;
  };
  const a0 = rx && ry ? onCircle(from) : from * DEG;
  let total = (rx && ry ? onCircle(from + sweep) : (from + sweep) * DEG) - a0;
  if (Math.abs(sweep) >= 360) total = 2 * Math.PI * Math.sign(sweep);
  const parts = Math.max(1, Math.ceil(Math.abs(total) / (Math.PI / 2) - 1e-6));
  const d = total / parts;
  const k = (4 / 3) * Math.tan(d / 4);
  const out: Step[] = [];
  for (let i = 0; i < parts; i++) {
    const [a, b] = [a0 + i * d, a0 + (i + 1) * d];
    out.push([
      'C',
      cx + rx * (Math.cos(a) - k * Math.sin(a)),
      cy + ry * (Math.sin(a) + k * Math.cos(a)),
      cx + rx * (Math.cos(b) + k * Math.sin(b)),
      cy + ry * (Math.sin(b) - k * Math.cos(b)),
      cx + rx * Math.cos(b),
      cy + ry * Math.sin(b),
    ]);
  }
  return out;
}

const poly = (...points: number[]): Step[] => {
  const out: Step[] = [];
  for (let i = 0; i < points.length; i += 2) out.push([i ? 'L' : 'M', points[i], points[i + 1]]);
  return [...out, ['Z']];
};
const open = (...points: number[]) => poly(...points).slice(0, -1);
const oval = (cx: number, cy: number, rx: number, ry: number): Step[] => [
  ['M', cx + rx, cy],
  ...arc(cx, cy, rx, ry, 0, 360),
  ['Z'],
];

/** Rectangle with one radius per corner, clockwise from the top left. */
function rounded(w: number, h: number, [a, b, c, d]: number[]): Step[] {
  return [
    ['M', 0, a],
    ...(a ? arc(a, a, a, a, 180, 90) : []),
    ['L', w - b, 0],
    ...(b ? arc(w - b, b, b, b, 270, 90) : []),
    ['L', w, h - c],
    ...(c ? arc(w - c, h - c, c, c, 0, 90) : []),
    ['L', d, h],
    ...(d ? arc(d, h - d, d, d, 90, 90) : []),
    ['Z'],
  ];
}

const star = (n: number, inner: number, w: number, h: number) => {
  const points: number[] = [];
  for (let i = 0; i < n * 2; i++) {
    const r = i % 2 ? inner : 0.5;
    const a = (i * Math.PI) / n - Math.PI / 2;
    points.push(w * (0.5 + r * Math.cos(a)), h * (0.5 + r * Math.sin(a)));
  }
  return poly(...points);
};

const cloud = (w: number, h: number): Step[] => {
  const bumps = 11;
  const at = (i: number) => {
    const a = (i / bumps) * 2 * Math.PI - Math.PI / 2;
    return [w * (0.5 + 0.42 * Math.cos(a)), h * (0.5 + 0.4 * Math.sin(a))];
  };
  const out: Step[] = [['M', ...(at(0) as [number, number])]];
  for (let i = 0; i < bumps; i++) {
    const [x0, y0] = at(i);
    const [x1, y1] = at(i + 1);
    const push = (x: number, y: number) => [x + (x - w / 2) * 0.34, y + (y - h / 2) * 0.34];
    out.push(['C', ...(push(x0, y0) as [number, number]), ...(push(x1, y1) as [number, number]), x1, y1]);
  }
  return [...out, ['Z']];
};

function preset(name: string, w: number, h: number, adj: (key: string, fallback: number) => number): Shape {
  const s = Math.min(w, h);
  const full: Shape['text'] = [0, 0, w, h];
  const solid = (steps: Step[], text = full): Shape => ({ outlines: [{ steps, fill: true, stroke: true }], text });
  const stroke = (steps: Step[]): Shape => ({ outlines: [{ steps, fill: false, stroke: true }], text: full });
  const a1 = (fallback: number) => adj('adj1', adj('adj', fallback)) / 100000;
  const a2 = (fallback: number) => adj('adj2', fallback) / 100000;
  const inset = (dx: number, dy = dx): Shape['text'] => [dx, dy, w - dx, h - dy];
  /** Every block arrow is the right arrow, turned. */
  const arrow = (dir: 'r' | 'l' | 'u' | 'd', both = false): Shape => {
    const [len, thick] = dir === 'r' || dir === 'l' ? [w, h] : [h, w];
    const shaft = (thick * a1(50000)) / 2;
    const head = Math.min(s * a2(50000), both ? len / 2 : len);
    const mid = thick / 2;
    const p = both
      ? [0, mid, head, 0, head, mid - shaft, len - head, mid - shaft, len - head, 0, len, mid, len - head, thick, len - head, mid + shaft, head, mid + shaft, head, thick]
      : [0, mid - shaft, len - head, mid - shaft, len - head, 0, len, mid, len - head, thick, len - head, mid + shaft, 0, mid + shaft];
    for (let i = 0; i < p.length; i += 2) {
      const [u, v] = [p[i], p[i + 1]];
      [p[i], p[i + 1]] = dir === 'r' ? [u, v] : dir === 'l' ? [len - u, v] : dir === 'd' ? [v, u] : [v, len - u];
    }
    const across = dir === 'r' || dir === 'l';
    return solid(poly(...p), across ? [0, mid - shaft, w, mid + shaft] : [mid - shaft, 0, mid + shaft, h]);
  };
  /** A box with a pointer that leaves the side closest to the tip. */
  const callout = (body: Step[], text = full): Shape => {
    const [tx, ty] = [w / 2 + w * a1(-20833), h / 2 + h * a2(62500)];
    const [dx, dy] = [(tx - w / 2) / w, (ty - h / 2) / h];
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return solid(body, text);
    const upright = Math.abs(dy) > Math.abs(dx);
    const near = (d: number) => (d < 0 ? 7 / 24 : 17 / 24);
    const bx = upright ? w * near(dx) : dx < 0 ? 0 : w;
    const by = upright ? (dy < 0 ? 0 : h) : h * near(dy);
    const [ox, oy] = upright ? [w / 8, 0] : [0, h / 8];
    const at = body.flatMap((step, i): Step[] => {
      const before = body[i - 1];
      if (step[0] !== 'L' || !before || before[0] === 'Z') return [step];
      const [x0, y0] = before.slice(-2) as number[];
      const [x1, y1] = [step[1], step[2]];
      const onSide = upright ? near0(y0 - by) && near0(y1 - by) : near0(x0 - bx) && near0(x1 - bx);
      if (!onSide) return [step];
      const sign = upright ? Math.sign(x1 - x0) : Math.sign(y1 - y0);
      return [['L', bx - ox * sign, by - oy * sign], ['L', tx, ty], ['L', bx + ox * sign, by + oy * sign], step];
    });
    return solid(at, text);
  };
  const brace = (left: boolean): Shape => {
    const r = Math.min((s * adj('adj1', 8333)) / 100000, h / 4);
    const m = h * a2(50000);
    const c = w / 2;
    const steps: Step[] = [
      ['M', w, 0], ['C', c, 0, c, 0, c, r], ['L', c, m - r], ['C', c, m, c, m, 0, m],
      ['C', c, m, c, m, c, m + r], ['L', c, h - r], ['C', c, h, c, h, w, h],
    ];
    return stroke(left ? steps : mirror(steps, w));
  };
  const bracket = (left: boolean): Shape => {
    const r = Math.min((s * adj('adj', 8333)) / 100000, h / 2);
    const steps: Step[] = [['M', w, 0], ['C', 0, 0, 0, 0, 0, r], ['L', 0, h - r], ['C', 0, h, 0, h, w, h]];
    return stroke(left ? steps : mirror(steps, w));
  };

  switch (name) {
    case 'roundRect':
    case 'flowChartAlternateProcess': {
      const r = s * Math.min(0.5, a1(16667));
      return solid(rounded(w, h, [r, r, r, r]), inset(r * 0.29));
    }
    case 'round1Rect':
      return solid(rounded(w, h, [0, s * a1(16667), 0, 0]));
    case 'round2SameRect': {
      const [r, q] = [s * a1(16667), s * a2(0)];
      return solid(rounded(w, h, [r, r, q, q]));
    }
    case 'round2DiagRect': {
      const [r, q] = [s * a1(16667), s * a2(0)];
      return solid(rounded(w, h, [r, q, r, q]));
    }
    case 'flowChartTerminator':
      return solid(rounded(w, h, [s / 2, s / 2, s / 2, s / 2]), inset(s * 0.15));
    case 'snip1Rect':
    case 'foldedCorner': {
      const r = s * a1(16667);
      return solid(name === 'snip1Rect' ? poly(0, 0, w - r, 0, w, r, w, h, 0, h) : poly(0, 0, w, 0, w, h - r, w - r, h, 0, h));
    }
    case 'ellipse':
    case 'flowChartConnector':
      return solid(oval(w / 2, h / 2, w / 2, h / 2), inset(w * 0.146, h * 0.146));
    case 'donut': {
      const d = s * a1(25000);
      return solid([...oval(w / 2, h / 2, w / 2, h / 2), ...oval(w / 2, h / 2, w / 2 - d, h / 2 - d)], inset(w * 0.146, h * 0.146));
    }
    case 'triangle':
    case 'flowChartExtract': {
      const x = w * a1(50000);
      return solid(poly(x, 0, w, h, 0, h), [x / 2, h / 2, (x + w) / 2, h]);
    }
    case 'rtTriangle':
      return solid(poly(0, 0, w, h, 0, h), [w / 12, (h * 7) / 12, (w * 7) / 12, (h * 11) / 12]);
    case 'flowChartMerge':
      return solid(poly(0, 0, w, 0, w / 2, h), [w / 4, 0, (w * 3) / 4, h / 2]);
    case 'diamond':
    case 'flowChartDecision':
      return solid(poly(w / 2, 0, w, h / 2, w / 2, h, 0, h / 2), inset(w / 4, h / 4));
    case 'parallelogram':
    case 'flowChartInputOutput': {
      const d = name === 'parallelogram' ? s * a1(25000) : w / 5;
      return solid(poly(d, 0, w, 0, w - d, h, 0, h), inset(d / 2, 0));
    }
    case 'trapezoid': {
      const d = s * a1(25000);
      return solid(poly(d, 0, w - d, 0, w, h, 0, h), inset(d / 2, 0));
    }
    case 'hexagon':
    case 'flowChartPreparation': {
      const d = name === 'hexagon' ? s * a1(25000) : w / 5;
      const [a, m] = [a1(25000), w / s / 4];
      const k = name === 'hexagon' ? (a > m ? 4 + (3 * (a - m)) / m : 2 + (2 * a) / m) / 24 : 0;
      return solid(poly(0, h / 2, d, 0, w - d, 0, w, h / 2, w - d, h, d, h), k ? inset(w * k, h * k) : inset(d, 0));
    }
    case 'octagon': {
      const d = s * a1(29289);
      return solid(poly(0, d, d, 0, w - d, 0, w, d, w, h - d, w - d, h, d, h, 0, h - d), inset(d / 2));
    }
    case 'pentagon':
      return solid(poly(w / 2, 0, w, h * 0.382, w * 0.81, h, w * 0.19, h, 0, h * 0.382), inset(w * 0.19, h * 0.2));
    case 'homePlate': {
      const d = s * a1(50000);
      return solid(poly(0, 0, w - d, 0, w, h / 2, w - d, h, 0, h), [0, 0, w - d / 2, h]);
    }
    case 'chevron': {
      const d = s * a1(50000);
      return solid(poly(0, 0, w - d, 0, w, h / 2, w - d, h, 0, h, d, h / 2), inset(d, 0));
    }
    case 'plus':
    case 'mathPlus': {
      const math = name === 'mathPlus';
      const [dx, dy] = math ? [w * 0.13, h * 0.13] : [0, 0];
      const t = math ? (s * a1(23520)) / 2 : s / 2 - s * a1(25000);
      const [x, y] = [w / 2, h / 2];
      const [tx, ty] = math ? [t, t] : [x - s * a1(25000), y - s * a1(25000)];
      return solid(
        poly(x - tx, dy, x + tx, dy, x + tx, y - ty, w - dx, y - ty, w - dx, y + ty, x + tx, y + ty, x + tx, h - dy, x - tx, h - dy, x - tx, y + ty, dx, y + ty, dx, y - ty, x - tx, y - ty)
      );
    }
    case 'mathMinus':
      return solid(poly(w * 0.13, h * (0.5 - a1(23520) / 2), w * 0.87, h * (0.5 - a1(23520) / 2), w * 0.87, h * (0.5 + a1(23520) / 2), w * 0.13, h * (0.5 + a1(23520) / 2)));
    case 'mathMultiply': {
      const t = (s * a1(23520)) / 2;
      const long = Math.hypot(w, h);
      const [ux, uy] = [w / long, h / long];
      const r = long * 0.26;
      const bar = (sx: number) => {
        const [dx, dy, nx, ny] = [ux * r * sx, uy * r, -uy * t * sx, ux * t];
        return poly(w / 2 - dx + nx, h / 2 - dy + ny, w / 2 + dx + nx, h / 2 + dy + ny, w / 2 + dx - nx, h / 2 + dy - ny, w / 2 - dx - nx, h / 2 - dy - ny);
      };
      return { outlines: [1, -1].map((sx) => ({ steps: bar(sx), fill: true, stroke: false })), text: full };
    }
    case 'mathEqual': {
      const [t, gap] = [h * a1(23520), (h * a2(11760)) / 2];
      const bar = (y: number) => poly(w * 0.13, y, w * 0.87, y, w * 0.87, y + t, w * 0.13, y + t);
      return solid([...bar(h / 2 - gap - t), ...bar(h / 2 + gap)]);
    }
    case 'star4':
      return solid(star(4, 0.19, w, h), inset(w * 0.3, h * 0.3));
    case 'star5':
      return solid(star(5, 0.19, w, h), inset(w * 0.3, h * 0.35));
    case 'star6':
      return solid(star(6, 0.29, w, h), inset(w * 0.2, h * 0.25));
    case 'star8':
    case 'irregularSeal1':
    case 'irregularSeal2':
      return solid(star(name === 'star8' ? 8 : 11, name === 'star8' ? 0.375 : 0.3, w, h), inset(w * 0.2, h * 0.25));
    case 'rightArrow':
    case 'notchedRightArrow':
    case 'stripedRightArrow':
      return arrow('r');
    case 'leftArrow':
      return arrow('l');
    case 'upArrow':
      return arrow('u');
    case 'downArrow':
      return arrow('d');
    case 'leftRightArrow':
      return arrow('r', true);
    case 'upDownArrow':
      return arrow('d', true);
    case 'can':
    case 'flowChartMagneticDisk': {
      const r = name === 'can' ? (s * a1(25000)) / 2 : h / 6;
      const body: Step[] = [['M', 0, r], ...arc(w / 2, r, w / 2, r, 180, 180), ['L', w, h - r], ...arc(w / 2, h - r, w / 2, r, 0, 180), ['Z']];
      const lid: Step[] = [['M', w, r], ...arc(w / 2, r, w / 2, r, 0, 180)];
      return { outlines: [{ steps: body, fill: true, stroke: true }, { steps: lid, fill: false, stroke: true }], text: [0, r * 2, w, h - r] };
    }
    case 'cube': {
      const d = s * a1(25000);
      const edges = [...open(0, d, w - d, d, w - d, h), ...open(w - d, d, w, 0)];
      return {
        outlines: [{ steps: poly(0, d, d, 0, w, 0, w, h - d, w - d, h, 0, h), fill: true, stroke: true }, { steps: edges, fill: false, stroke: true }],
        text: [0, d, w - d, h],
      };
    }
    case 'line':
    case 'straightConnector1':
      return stroke(open(0, 0, w, h));
    case 'bentConnector2':
      return stroke(open(0, 0, w, 0, w, h));
    case 'bentConnector3':
      return stroke(open(0, 0, w * a1(50000), 0, w * a1(50000), h, w, h));
    case 'bentConnector4':
      return stroke(open(0, 0, w * a1(50000), 0, w * a1(50000), h * a2(50000), w, h * a2(50000), w, h));
    case 'bentConnector5': {
      const x = (w * adj('adj3', 50000)) / 100000;
      return stroke(open(0, 0, w * a1(50000), 0, w * a1(50000), h * a2(50000), x, h * a2(50000), x, h, w, h));
    }
    case 'curvedConnector2':
      return stroke([['M', 0, 0], ['C', w / 2, 0, w, h / 2, w, h]]);
    case 'curvedConnector3':
    case 'curvedConnector4':
    case 'curvedConnector5': {
      const x = w * a1(50000);
      return stroke([['M', 0, 0], ['C', x / 2, 0, x, h / 4, x, h / 2], ['C', x, (h * 3) / 4, (x + w) / 2, h, w, h]]);
    }
    case 'arc': {
      const [from, to] = [adj('adj1', 16200000) / 60000, adj('adj2', 0) / 60000];
      const sweep = (((to - from) % 360) + 360) % 360;
      const [first] = arc(w / 2, h / 2, w / 2, h / 2, from - 0.001, 0.001);
      return stroke([['M', first[5] as number, first[6] as number], ...arc(w / 2, h / 2, w / 2, h / 2, from, sweep)]);
    }
    case 'leftBrace':
      return brace(true);
    case 'rightBrace':
      return brace(false);
    case 'leftBracket':
      return bracket(true);
    case 'rightBracket':
      return bracket(false);
    case 'bracePair':
    case 'bracketPair': {
      const part = Math.min(w / 4, s * a1(16667));
      const one = preset(name === 'bracePair' ? 'leftBrace' : 'leftBracket', part, h, () => 40000).outlines[0].steps;
      return { outlines: [{ steps: [...one, ...mirror(one, w)], fill: false, stroke: true }], text: inset(part / 2) };
    }
    case 'wedgeRectCallout':
      return callout([['M', 0, h], ['L', 0, 0], ['L', w, 0], ['L', w, h], ['L', 0, h], ['Z']]);
    case 'wedgeRoundRectCallout': {
      const r = (s * adj('adj3', 16667)) / 100000;
      return callout([['M', 0, h - r], ['L', 0, r], ...rounded(w, h, [r, r, r, r]).slice(1)], inset(r * 0.29));
    }
    case 'wedgeEllipseCallout': {
      const [tx, ty] = [w / 2 + w * a1(-20833), h / 2 + h * a2(62500)];
      const angle = Math.atan2((ty - h / 2) / h, (tx - w / 2) / w) / DEG;
      const [cx, cy, rx, ry] = [w / 2, h / 2, w / 2, h / 2];
      const start = Math.atan2(Math.sin((angle + 11) * DEG) * ry, Math.cos((angle + 11) * DEG) * rx) / DEG;
      const end = Math.atan2(Math.sin((angle - 11) * DEG) * ry, Math.cos((angle - 11) * DEG) * rx) / DEG;
      const sweep = (((end - start) % 360) + 360) % 360;
      return solid([['M', tx, ty], ['L', cx + rx * Math.cos((angle + 11) * DEG), cy + ry * Math.sin((angle + 11) * DEG)], ...arc(cx, cy, rx, ry, start, sweep), ['Z']], inset(w * 0.146, h * 0.146));
    }
    case 'cloud':
      return solid(cloud(w, h), inset(w * 0.15, h * 0.17));
    case 'cloudCallout': {
      const [tx, ty] = [w / 2 + w * a1(-20833), h / 2 + h * a2(62500)];
      const [dx, dy] = [tx - w / 2, ty - h / 2];
      const edge = 0.5 / Math.max(0.5, Math.hypot(dx / w, dy / h));
      const puffs = [0.25, 0.6, 1].map((t, i) => {
        const k = edge + (1 - edge) * t;
        return { steps: oval(w / 2 + dx * k, h / 2 + dy * k, s * (0.08 - i * 0.025), s * (0.08 - i * 0.025)), fill: true, stroke: true };
      });
      return { outlines: [{ steps: cloud(w, h), fill: true, stroke: true }, ...puffs], text: inset(w * 0.15, h * 0.17) };
    }
    case 'borderCallout1':
    case 'callout1':
    case 'accentCallout1':
    case 'accentBorderCallout1': {
      const at = (key: string, fallback: number, side: number) => (side * adj(key, fallback)) / 100000;
      const pointer = open(at('adj2', -8333, w), at('adj1', 18750, h), at('adj4', -38333, w), at('adj3', 112500, h));
      return {
        outlines: [{ steps: poly(0, 0, w, 0, w, h, 0, h), fill: true, stroke: /border/i.test(name) }, { steps: pointer, fill: false, stroke: true }],
        text: full,
      };
    }
    case 'flowChartDocument':
      return solid([['M', 0, 0], ['L', w, 0], ['L', w, h * 0.8], ['C', w / 2, h * 0.8, w / 2, h * 1.1, 0, h * 0.93], ['Z']], [0, 0, w, h * 0.8]);
    case 'frame': {
      const d = s * a1(12500);
      return solid([...poly(0, 0, w, 0, w, h, 0, h), ...poly(d, d, d, h - d, w - d, h - d, w - d, d)], inset(d));
    }
    default:
      return solid(poly(0, 0, w, 0, w, h, 0, h));
  }
}

const mirror = (steps: Step[], w: number) =>
  steps.map((step) => step.map((v, i) => (typeof v === 'number' && i % 2 ? w - v : v)) as Step);

/** Office's little formula language for shape geometry. */
function guides(lists: (Element | null)[], w: number, h: number) {
  const s = Math.min(w, h);
  const known = new Map<string, number>(
    Object.entries({
      w, h, l: 0, t: 0, r: w, b: h, hc: w / 2, vc: h / 2, ss: s, ls: Math.max(w, h),
      cd2: 10800000, cd4: 5400000, cd8: 2700000, '3cd4': 16200000, '3cd8': 8100000, '5cd8': 13500000, '7cd8': 18900000,
    })
  );
  for (const n of [2, 3, 4, 5, 6, 8, 10, 12, 16, 32]) {
    known.set(`wd${n}`, w / n).set(`hd${n}`, h / n).set(`ssd${n}`, s / n);
  }
  const value = (v: string | null | undefined) => known.get(v ?? '') ?? (Number(v) || 0);
  const rad = (v: number) => (v / 60000) * DEG;
  for (const gd of lists.flatMap((list) => kids(list, 'gd'))) {
    const [op, ...args] = (gd.getAttribute('fmla') ?? '').trim().split(/\s+/);
    const [x, y, z] = args.map(value);
    const results: Record<string, () => number> = {
      val: () => x,
      '*/': () => (x * y) / (z || 1),
      '+-': () => x + y - z,
      '+/': () => (x + y) / (z || 1),
      '?:': () => (x > 0 ? y : z),
      abs: () => Math.abs(x),
      at2: () => (Math.atan2(y, x) / DEG) * 60000,
      cat2: () => x * Math.cos(Math.atan2(z, y)),
      sat2: () => x * Math.sin(Math.atan2(z, y)),
      cos: () => x * Math.cos(rad(y)),
      sin: () => x * Math.sin(rad(y)),
      tan: () => x * Math.tan(rad(y)),
      max: () => Math.max(x, y),
      min: () => Math.min(x, y),
      mod: () => Math.hypot(x, y, z),
      pin: () => Math.min(Math.max(x, y), z),
      sqrt: () => Math.sqrt(x),
    };
    known.set(gd.getAttribute('name') ?? '', results[op]?.() ?? 0);
  }
  return value;
}

function custom(geom: Element, w: number, h: number): Shape {
  const EMU = 12700;
  const value = guides([kid(geom, 'avLst'), kid(geom, 'gdLst')], w * EMU, h * EMU);
  const outlines = kids(kid(geom, 'pathLst'), 'path').map((path): Outline => {
    const sx = w / (Number(path.getAttribute('w')) || w * EMU);
    const sy = h / (Number(path.getAttribute('h')) || h * EMU);
    const steps: Step[] = [];
    let [px, py] = [0, 0];
    for (const cmd of kids(path)) {
      const p = kids(cmd, 'pt').flatMap((pt) => [value(pt.getAttribute('x')) * sx, value(pt.getAttribute('y')) * sy]);
      if (cmd.localName === 'moveTo') steps.push(['M', p[0], p[1]]);
      else if (cmd.localName === 'lnTo') steps.push(['L', p[0], p[1]]);
      else if (cmd.localName === 'cubicBezTo') steps.push(['C', p[0], p[1], p[2], p[3], p[4], p[5]]);
      else if (cmd.localName === 'quadBezTo')
        steps.push(['C', px + ((p[0] - px) * 2) / 3, py + ((p[1] - py) * 2) / 3, p[2] + ((p[0] - p[2]) * 2) / 3, p[3] + ((p[1] - p[3]) * 2) / 3, p[2], p[3]]);
      else if (cmd.localName === 'arcTo') {
        const [rx, ry] = [value(cmd.getAttribute('wR')) * sx, value(cmd.getAttribute('hR')) * sy];
        const [from, sweep] = [value(cmd.getAttribute('stAng')) / 60000, value(cmd.getAttribute('swAng')) / 60000];
        const back = arc(0, 0, rx, ry, from, 0)[0] as number[];
        steps.push(...arc(px - back[5], py - back[6], rx, ry, from, sweep));
      } else if (cmd.localName === 'close') steps.push(['Z']);
      const last = steps[steps.length - 1];
      if (last && last[0] !== 'Z') [px, py] = last.slice(-2) as number[];
    }
    return { steps, fill: path.getAttribute('fill') !== 'none', stroke: path.getAttribute('stroke') !== '0' };
  });
  const rect = kid(geom, 'rect');
  const side = (name: string, spare: number) => (rect ? value(rect.getAttribute(name)) / EMU : spare);
  return { outlines, text: [side('l', 0), side('t', 0), side('r', w), side('b', h)] };
}

export function shapeOf(geom: Element | null, w: number, h: number): Shape {
  if (geom?.localName === 'custGeom') return custom(geom, w, h);
  const set = new Map(
    kids(kid(geom, 'avLst'), 'gd').map((gd) => [gd.getAttribute('name') ?? '', Number((gd.getAttribute('fmla') ?? '').replace('val ', ''))])
  );
  return preset(geom?.getAttribute('prst') ?? 'rect', w, h, (key, fallback) => set.get(key) ?? fallback);
}

export function trace(ctx: CanvasRenderingContext2D, steps: Step[]) {
  ctx.beginPath();
  for (const step of steps) {
    if (step[0] === 'M') ctx.moveTo(step[1], step[2]);
    else if (step[0] === 'L') ctx.lineTo(step[1], step[2]);
    else if (step[0] === 'C') ctx.bezierCurveTo(step[1], step[2], step[3], step[4], step[5], step[6]);
    else ctx.closePath();
  }
}

/** The two ends of an open path, each with the point it is coming from. */
export function endsOf(steps: Step[]): { head: number[]; tail: number[] } | null {
  if (steps.length < 2 || steps.some((s) => s[0] === 'Z')) return null;
  const points = steps.flatMap((s) => s.slice(1) as number[]);
  const pair = (i: number) => points.slice(i, i + 2);
  const away = (from: number[], order: number[]) => {
    for (const i of order) if (Math.hypot(pair(i)[0] - from[0], pair(i)[1] - from[1]) > 0.01) return pair(i);
    return from;
  };
  const at = Array.from({ length: points.length / 2 }, (_, i) => i * 2);
  const [first, last] = [pair(0), pair(points.length - 2)];
  return { head: [...first, ...away(first, at)], tail: [...last, ...away(last, at.reverse())] };
}
