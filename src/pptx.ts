import type { DocPage, LectureDoc } from './lectureDoc.js';
import { glyphWidth, readPage, type PageText, type TextRun } from './lectureText.js';
import { cssFont, measureWith, openOffice, paintLine, type OfficeFile } from './office.js';
import { endsOf, kid, kids, shapeOf, trace, type Outline, type Shape, type Step } from './pptxShape.js';
import { attrOf, isWide, paintMarks, TextSetter, type PlacedLine, type TextBlock, type TextStyle } from './pptxText.js';
import { css, openPart, Theme, type Fill, type Part } from './pptxTheme.js';

const EMU = 12700;
const MISSING = '#e9e9ec';

type Matrix = [number, number, number, number, number, number];
type Pictures = Map<string, HTMLImageElement>;

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Where a shape sits after every group around it had its say. */
interface Placed extends Rect {
  turn: number;
  flipH: boolean;
  flipV: boolean;
}

/** How a group places its children, plus the fill they may borrow. */
interface Frame {
  matrix: Matrix;
  place(rect: Placed): Placed;
  fill?: Fill;
}

const times = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[2] * n[1],
  m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3],
  m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4],
  m[1] * n[4] + m[3] * n[5] + m[5],
];

const turnAbout = ({ x, y, w, h }: Rect, degrees: number): Matrix => {
  const [cx, cy] = [x + w / 2, y + h / 2];
  const a = (degrees * Math.PI) / 180;
  const [cos, sin] = [Math.cos(a), Math.sin(a)];
  return [cos, sin, -sin, cos, cx - cos * cx + sin * cy, cy - sin * cx - cos * cy];
};

const isOn = (v: string | null | undefined) => v === '1' || v === 'true';

function readXfrm(xfrm: Element | null): Placed | null {
  const [off, ext] = [kid(xfrm, 'off'), kid(xfrm, 'ext')];
  if (!xfrm || !off || !ext) return null;
  return {
    x: Number(off.getAttribute('x')) / EMU,
    y: Number(off.getAttribute('y')) / EMU,
    w: Number(ext.getAttribute('cx')) / EMU,
    h: Number(ext.getAttribute('cy')) / EMU,
    turn: Number(xfrm.getAttribute('rot') ?? 0) / 60000,
    flipH: isOn(xfrm.getAttribute('flipH')),
    flipV: isOn(xfrm.getAttribute('flipV')),
  };
}

const placeholder = (sp: Element) => {
  const holder = kids(sp).find((k) => /^nv.*Pr$/.test(k.localName));
  return kid(kid(holder, 'nvPr'), 'ph');
};

const BODY_LIKE = ['body', 'obj', 'subTitle', 'tbl', 'chart', 'pic', 'media', 'dgm', 'clipArt'];
const roleOf = (type: string) => (type === 'ctrTitle' || type === 'title' ? 'title' : BODY_LIKE.includes(type) ? 'body' : type);

/** The layout or master placeholder that `ph` takes its missing settings from. */
function ancestor(part: Part | null, ph: Element, byIndex: boolean): Element | null {
  const all = Array.from(part?.root.getElementsByTagName('p:sp') ?? []).flatMap((sp) => {
    const own = placeholder(sp);
    return own ? [{ sp, type: own.getAttribute('type') ?? 'obj', idx: own.getAttribute('idx') ?? '0' }] : [];
  });
  const [type, idx] = [ph.getAttribute('type') ?? 'obj', ph.getAttribute('idx')];
  return (
    (byIndex && idx !== null ? all.find((o) => o.idx === idx && roleOf(o.type) === roleOf(type)) : undefined) ??
    all.find((o) => o.type === type) ??
    all.find((o) => roleOf(o.type) === roleOf(type)) ??
    { sp: null }
  ).sp;
}

/** Office keeps a new drawing and an older stand-in side by side. The stand-in is the one we can draw. */
function standIn(alternate: Element): Element[] {
  const spare = kids(kid(alternate, 'Fallback'));
  return spare.length ? spare : kids(kid(alternate, 'Choice'));
}

class SlidePainter {
  /** Text in the order it was painted: passages, made of lines, made of runs. */
  readonly passages: TextRun[][][] = [];
  private readonly setter: TextSetter;
  private part: Part;

  constructor(
    private readonly deck: Deck,
    private readonly slide: SlideParts,
    private readonly ctx: CanvasRenderingContext2D | null,
    private readonly pictures: Pictures
  ) {
    this.part = slide.slide;
    this.setter = new TextSetter(slide.theme, slide.slide, deck.measure);
  }

  paint() {
    const { slide, layout, master } = this.slide;
    this.background();
    const frame: Frame = { matrix: [1, 0, 0, 1, 0, 0], place: (r) => r };
    const showsMaster = (part: Part | null) => part?.root.getAttribute('showMasterSp') !== '0';
    const layers = [showsMaster(slide) && showsMaster(layout) ? master : null, showsMaster(slide) ? layout : null, slide];
    for (const part of layers) {
      if (!part) continue;
      this.part = part;
      const tree = kid(kid(part.root, 'cSld'), 'spTree');
      this.each(kids(tree).filter((el) => part === slide || !placeholder(el)), frame);
    }
  }

  private each(els: Element[], frame: Frame) {
    for (const el of els) {
      this.ctx?.save();
      try {
        this.one(el, frame);
      } catch (e) {
        console.warn('这一页有个图形画不出来', e);
      } finally {
        this.ctx?.restore();
      }
    }
  }

  private one(el: Element, frame: Frame) {
    const holder = kids(el).find((k) => /^nv.*Pr$/.test(k.localName));
    if (isOn(kid(holder, 'cNvPr')?.getAttribute('hidden'))) return;
    switch (el.localName) {
      case 'AlternateContent': return this.each(standIn(el), frame);
      case 'grpSp': return this.group(el, frame);
      case 'graphicFrame': return this.graphic(el, frame);
      case 'sp':
      case 'cxnSp':
      case 'pic': return this.shape(el, frame);
    }
  }

  private group(el: Element, frame: Frame) {
    const spPr = kid(el, 'grpSpPr');
    const xfrm = kid(spPr, 'xfrm');
    const own = readXfrm(xfrm);
    const inner = kids(el).filter((k) => !/^(nvGrpSpPr|grpSpPr|extLst)$/.test(k.localName));
    if (!own) return this.each(inner, frame);
    const box = frame.place(own);
    const [from, size] = [kid(xfrm, 'chOff'), kid(xfrm, 'chExt')];
    const [cx, cy] = [Number(from?.getAttribute('x') ?? own.x * EMU) / EMU, Number(from?.getAttribute('y') ?? own.y * EMU) / EMU];
    const sx = box.w / (Number(size?.getAttribute('cx')) / EMU || own.w || 1);
    const sy = box.h / (Number(size?.getAttribute('cy')) / EMU || own.h || 1);
    this.each(inner, {
      matrix: times(frame.matrix, turnAbout(box, box.turn)),
      fill: this.slide.theme.fill(spPr, this.part, undefined, frame.fill) ?? frame.fill,
      place: (r) => {
        const sideways = Math.abs((((r.turn % 180) + 180) % 180) - 90) < 45;
        const [kx, ky] = sideways ? [sy, sx] : [sx, sy];
        const [w, h] = [r.w * kx, r.h * ky];
        let x = box.x + (r.x + r.w / 2 - cx) * sx;
        let y = box.y + (r.y + r.h / 2 - cy) * sy;
        if (box.flipH) x = 2 * box.x + box.w - x;
        if (box.flipV) y = 2 * box.y + box.h - y;
        return {
          x: x - w / 2, y: y - h / 2, w, h,
          turn: box.flipH !== box.flipV ? -r.turn : r.turn,
          flipH: r.flipH !== box.flipH,
          flipV: r.flipV !== box.flipV,
        };
      },
    });
  }

  private shape(el: Element, frame: Frame) {
    const { theme, layout, master } = this.slide;
    const ph = placeholder(el);
    const onLayout = ph ? ancestor(layout, ph, true) : null;
    const onMaster = ph ? ancestor(master, placeholder(onLayout ?? el) ?? ph, false) : null;
    const family = [el, onLayout, onMaster];
    const parts = [this.part, layout ?? this.part, master ?? this.part];
    const props = family.map((sp) => kid(sp, 'spPr'));
    const own = props.map((p) => readXfrm(kid(p, 'xfrm'))).find((r) => r) ?? null;
    if (!own) return;
    const box = frame.place(own);
    const matrix = times(frame.matrix, turnAbout(box, box.turn));
    const style = kid(el, 'style');

    const geom = props.map((p) => kid(p, 'custGeom', 'prstGeom')).find((g) => g) ?? null;
    const shape = shapeOf(geom, box.w, box.h);
    if (el.localName === 'cxnSp') shape.outlines.forEach((o) => (o.fill = false));
    let fill: Fill | undefined;
    if (el.localName === 'pic') fill = { kind: 'picture', el: kid(el, 'blipFill') ?? el, part: this.part };
    props.forEach((p, i) => (fill ??= theme.fill(p, parts[i], undefined, frame.fill)));
    fill ??= theme.styleFill(kid(style, 'fillRef'));

    if (this.ctx) {
      this.ctx.save();
      this.ctx.transform(...matrix);
      this.ctx.translate(box.x + (box.flipH ? box.w : 0), box.y + (box.flipV ? box.h : 0));
      this.ctx.scale(box.flipH ? -1 : 1, box.flipV ? -1 : 1);
      if (fill) this.fillShape(shape.outlines, fill, box);
      this.strokeShape(shape.outlines, props.map((p) => kid(p, 'ln')), kid(style, 'lnRef'));
      this.ctx.restore();
    }

    const body = kid(el, 'txBody');
    if (!body) return;
    const role = ph ? roleOf(ph.getAttribute('type') ?? 'obj') : 'none';
    const styles = kid(master?.root, 'txStyles');
    const inherited = kid(styles, role === 'title' ? 'titleStyle' : role === 'body' ? 'bodyStyle' : 'otherStyle');
    const fontRef = kid(style, 'fontRef');
    const text: TextStyle = {
      lists: [
        kid(body, 'lstStyle'),
        ...[onLayout, onMaster].filter((sp) => sp).map((sp) => kid(kid(sp, 'txBody'), 'lstStyle')),
        ...(ph ? [inherited] : [this.deck.defaultText, inherited]),
      ],
      bodies: [body, kid(onLayout, 'txBody'), kid(onMaster, 'txBody')].map((b) => kid(b, 'bodyPr')),
      color: theme.color(fontRef),
      fontRef: fontRef?.getAttribute('idx') ?? undefined,
    };
    const separate = readXfrm(kid(el, 'txXfrm'));
    if (separate) this.textBox(body, text, frame.place(separate), matrix);
    else this.textBox(body, text, textRect(box, shape), box.flipV ? times(matrix, turnAbout(box, 180)) : matrix);
  }

  private textBox(body: Element, style: TextStyle, box: Rect, matrix: Matrix) {
    if (!kids(body, 'p').some((p) => kids(p).some((k) => /^(r|fld|m)$/.test(k.localName)))) return;
    const side = (name: string, spare: number) => Number(attrOf(style.bodies, name) ?? spare) / EMU;
    const [l, t, r, b] = [side('lIns', 91440), side('tIns', 45720), side('rIns', 91440), side('bIns', 45720)];
    const vert = attrOf(style.bodies, 'vert') ?? 'horz';
    let area: Rect = { x: box.x + l, y: box.y + t, w: Math.max(1, box.w - l - r), h: box.h - t - b };
    const turned = vert !== 'horz';
    const upright = /^(eaVert|wordArtVert)/.test(vert);
    if (turned) {
      const turn = turnAbout(area, vert === 'vert270' ? 270 : 90);
      area = { x: area.x + (area.w - area.h) / 2, y: area.y + (area.h - area.w) / 2, w: Math.max(1, area.h), h: area.w };
      matrix = times(matrix, turn);
    }

    const fit = style.bodies.map((p) => kid(p, 'normAutofit', 'spAutoFit', 'noAutofit')).find((f) => f);
    const free = attrOf(style.bodies, 'wrap') === 'none';
    const block = this.fitted(body, style, area, free, fit ?? null, kid(style.bodies[0], 'normAutofit') !== null);

    const anchor = attrOf(style.bodies, 'anchor') ?? 't';
    const slack = area.h - block.height;
    const y = area.y + (anchor === 'ctr' ? slack / 2 : anchor === 'b' ? slack : 0);
    this.lines(block.lines, area.x, y, matrix, upright);
  }

  private fitted(body: Element, style: TextStyle, area: Rect, free: boolean, fit: Element | null, shrinks: boolean): TextBlock {
    const zoom = Number(fit?.getAttribute('fontScale') ?? 100000) / 100000;
    const squeeze = Number(fit?.getAttribute('lnSpcReduction') ?? 0) / 100000;
    if (free) {
      const wide = this.setter.set(body, style, 1e5, zoom, squeeze);
      const block = this.setter.set(body, style, Math.max(1, wide.width), zoom, squeeze);
      const algn = attrOf([kid(kids(body, 'p')[0], 'pPr'), ...style.lists.map((s) => kid(s, 'lvl1pPr'))], 'algn');
      const over = area.w - wide.width;
      const shift = algn === 'ctr' || isOn(attrOf(style.bodies, 'anchorCtr')) ? over / 2 : algn === 'r' ? over : 0;
      return { ...block, lines: block.lines.map((line) => ({ ...line, x: line.x + shift, bullet: line.bullet && { ...line.bullet, x: line.bullet.x + shift } })) };
    }
    let block = this.setter.set(body, style, area.w, zoom, squeeze);
    // The writer's fonts may be missing here, and the spare ones can be a little wider.
    // A box that was sized to its text then wraps once too often, so give it some room first.
    if (fit?.localName === 'spAutoFit') {
      for (const wider of [1.04, 1.1, 1.18]) {
        if (block.height <= area.h * 1.08 + 4) break;
        if (area.x + area.w * wider > this.deck.width) break;
        const next = this.setter.set(body, style, area.w * wider, zoom, squeeze);
        if (next.lines.length < block.lines.length) block = next;
      }
    } else if (shrinks) {
      for (let z = zoom * 0.96; block.height > area.h + 2 && z > zoom * 0.7; z *= 0.96) block = this.setter.set(body, style, area.w, z, squeeze);
    }
    return block;
  }

  private lines(lines: PlacedLine[], x: number, y: number, matrix: Matrix, upright = false) {
    const { ctx } = this;
    ctx?.save();
    ctx?.transform(...matrix);
    let passage: TextRun[][] | undefined;
    for (const l of lines) {
      const [left, base] = [x + l.x, y + l.baseline];
      if (l.bullet && ctx) {
        ctx.font = cssFont(l.bullet.font);
        ctx.fillStyle = l.bullet.color;
        ctx.fillText(l.bullet.text, x + l.bullet.x, base);
      }
      if (ctx) paintMarks(ctx, l.line, left, base);
      const runs = upright ? this.uprightLine(l, left, base) : paintLine(ctx, l.line, left, base);
      const placed = runs
        .map((run) => ({ ...run, transform: times(matrix, run.transform as Matrix) as number[] }))
        .filter(({ transform: [a, b] }) => a > 0 && Math.abs(b) <= a * 0.2);
      if (!l.joins || !passage) this.passages.push((passage = []));
      if (placed.length) passage.push(placed);
    }
    ctx?.restore();
  }

  /** A column of Chinese: the line runs down the page, yet every character stands up. */
  private uprightLine({ line }: PlacedLine, left: number, base: number): TextRun[] {
    const { ctx } = this;
    const runs: TextRun[] = [];
    for (const p of line.pieces) {
      let x = left + p.x;
      for (const c of Array.from(p.text)) {
        const w = this.deck.measure(c, p.font);
        const s = p.font.size;
        const stands = isWide(c) && !/[（）《》「」『』【】〈〉—…～：]/.test(c);
        const at: Matrix = stands ? [0, -1, 1, 0, x + s * 0.88, base + s * 0.12] : [1, 0, 0, 1, x, base];
        if (ctx) {
          ctx.save();
          ctx.font = cssFont(p.font);
          ctx.fillStyle = p.color;
          ctx.transform(...at);
          ctx.fillText(c, 0, 0);
          ctx.restore();
        }
        runs.push({ str: c, width: w, transform: times(at, [s, 0, 0, -s, 0, 0]) });
        x += w;
      }
    }
    return runs;
  }

  private graphic(el: Element, frame: Frame) {
    const own = readXfrm(kid(el, 'xfrm'));
    const data = kid(kid(el, 'graphic'), 'graphicData');
    if (!own) return;
    const box = frame.place(own);
    const table = kid(data, 'tbl');
    if (table) return this.table(table, box, frame.matrix);
    const picture = Array.from(data?.getElementsByTagName('p:pic') ?? []).pop();
    if (picture && kid(kid(picture, 'spPr'), 'xfrm')) return this.shape(picture, frame);
    const drawing = this.diagram(data);
    if (drawing) {
      const back = this.part;
      this.part = drawing;
      this.each(kids(kid(drawing.root, 'spTree')), {
        ...frame,
        place: (r) => frame.place({ ...r, x: r.x + own.x, y: r.y + own.y }),
      });
      this.part = back;
      return;
    }
    this.missing(box, frame.matrix);
  }

  private missing(box: Rect, matrix: Matrix) {
    if (!this.ctx) return;
    this.ctx.transform(...matrix);
    this.ctx.fillStyle = MISSING;
    this.ctx.fillRect(box.x, box.y, box.w, box.h);
  }

  /** SmartArt comes with a ready drawing, named inside its data part. */
  private diagram(data: Element | null): Part | null {
    const source = this.part.links.get(kid(data, 'relIds')?.getAttribute('r:dm') ?? '');
    if (!source || !this.deck.file.has(source)) return null;
    const root = this.deck.file.xml(source).documentElement;
    const model = Array.from(root.getElementsByTagName('*')).find((n) => n.localName === 'dataModelExt');
    const path = this.part.links.get(model?.getAttribute('relId') ?? '');
    return path && this.deck.file.has(path) ? this.deck.part(path) : null;
  }

  private table(tbl: Element, box: Placed, matrix: Matrix) {
    const { theme } = this.slide;
    const tblPr = kid(tbl, 'tblPr');
    const styleId = kid(tblPr, 'tableStyleId')?.textContent?.trim();
    const look = this.deck.tableStyles.find((s) => s.getAttribute('styleId') === styleId) ?? builtInTableStyle(styleId ?? '');
    const has = (name: string) => isOn(tblPr?.getAttribute(name));
    const cols = kids(kid(tbl, 'tblGrid'), 'gridCol').map((c) => Number(c.getAttribute('w')) / EMU);
    const rows = kids(tbl, 'tr');
    const heights = rows.map((r) => Number(r.getAttribute('h')) / EMU);
    const cells = rows.flatMap((row, r) =>
      kids(row, 'tc').flatMap((tc, c) => {
        if (isOn(tc.getAttribute('hMerge')) || isOn(tc.getAttribute('vMerge'))) return [];
        const [cs, rs] = [Number(tc.getAttribute('gridSpan') ?? 1), Number(tc.getAttribute('rowSpan') ?? 1)];
        const pr = kid(tc, 'tcPr');
        const band = (r - (has('firstRow') ? 1 : 0)) % 2 === 0 ? 'band1H' : 'band2H';
        const parts = [
          has('firstRow') && r === 0 && 'firstRow',
          has('lastRow') && r === rows.length - 1 && 'lastRow',
          has('firstCol') && c === 0 && 'firstCol',
          has('lastCol') && c + cs === cols.length && 'lastCol',
          has('bandRow') && !(has('firstRow') && r === 0) && band,
          'wholeTbl',
        ].flatMap((name) => (name ? [kid(look, name)] : []));
        const inset = (name: string, spare: number) => Number(pr?.getAttribute(name) ?? spare) / EMU;
        const [l, t, right, b] = [inset('marL', 91440), inset('marT', 45720), inset('marR', 91440), inset('marB', 45720)];
        const w = cols.slice(c, c + cs).reduce((a, v) => a + v, 0);
        const body = kid(tc, 'txBody');
        const words = parts.map((p) => kid(p, 'tcTxStyle'));
        const style: TextStyle = {
          lists: [kid(body, 'lstStyle'), this.deck.defaultText],
          bodies: [],
          color: words.map((p) => theme.color(p)).find((v) => v),
          fontRef: words.map((p) => kid(p, 'fontRef')?.getAttribute('idx')).find((v) => v) ?? undefined,
          bold: words.some((p) => p?.getAttribute('b') === 'on') || undefined,
        };
        const block = body && this.setter.set(body, style, Math.max(1, w - l - right));
        return [{ r, c, cs, rs, w, pr, parts, l, t, b, block }];
      })
    );
    for (const { r, rs, t, b, block } of cells) if (rs === 1 && block) heights[r] = Math.max(heights[r], block.height + t + b);
    for (const { r, rs, t, b, block } of cells) {
      const lack = (block?.height ?? 0) + t + b - heights.slice(r, r + rs).reduce((a, v) => a + v, 0);
      if (rs > 1 && lack > 0) heights[r + rs - 1] += lack;
    }
    const sum = (list: number[], to: number) => list.slice(0, to).reduce((a, v) => a + v, 0);
    const placed = cells.map((cell) => ({
      ...cell,
      box: { x: box.x + sum(cols, cell.c), y: box.y + sum(heights, cell.r), w: cell.w, h: sum(heights.slice(cell.r), cell.rs) },
    }));

    this.ctx?.save();
    this.ctx?.transform(...matrix);
    for (const { pr, parts, box: at } of placed) {
      let fill = theme.fill(pr, this.part);
      for (const p of parts) {
        const tcStyle = kid(p, 'tcStyle');
        fill ??= theme.fill(kid(tcStyle, 'fill'), this.part) ?? theme.styleFill(kid(tcStyle, 'fillRef'));
      }
      if (fill && this.ctx) {
        this.ctx.save();
        this.ctx.translate(at.x, at.y);
        this.fillShape([{ steps: [['M', 0, 0], ['L', at.w, 0], ['L', at.w, at.h], ['L', 0, at.h], ['Z']], fill: true, stroke: false }], fill, at);
        this.ctx.restore();
      }
    }
    for (const { pr, parts, box: at, r, c, cs, rs } of placed) {
      const edge = (own: string, outer: string, inner: string, atEdge: boolean, steps: Step[]) => {
        const lines = [kid(pr, own)];
        let ref: Element | null = null;
        for (const p of parts) {
          const side = kid(kid(kid(p, 'tcStyle'), 'tcBdr'), atEdge || p?.localName !== 'wholeTbl' ? outer : inner);
          lines.push(kid(side, 'ln'));
          ref ??= kid(side, 'lnRef');
        }
        this.strokeShape([{ steps, fill: false, stroke: true }], lines, ref);
      };
      const [x0, y0, x1, y1] = [at.x, at.y, at.x + at.w, at.y + at.h];
      edge('lnL', 'left', 'insideV', c === 0, [['M', x0, y0], ['L', x0, y1]]);
      edge('lnR', 'right', 'insideV', c + cs === cols.length, [['M', x1, y0], ['L', x1, y1]]);
      edge('lnT', 'top', 'insideH', r === 0, [['M', x0, y0], ['L', x1, y0]]);
      edge('lnB', 'bottom', 'insideH', r + rs === rows.length, [['M', x0, y1], ['L', x1, y1]]);
    }
    this.ctx?.restore();
    for (const { pr, box: at, l, t, b, block } of placed) {
      if (!block) continue;
      const anchor = pr?.getAttribute('anchor') ?? 't';
      const slack = at.h - t - b - block.height;
      this.lines(block.lines, at.x + l, at.y + t + (anchor === 'ctr' ? slack / 2 : anchor === 'b' ? slack : 0), matrix);
    }
  }

  private background() {
    const { ctx } = this;
    if (!ctx) return;
    const { width: w, height: h } = this.deck;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w, h);
    for (const part of [this.slide.slide, this.slide.layout, this.slide.master]) {
      const bg = kid(kid(part?.root, 'cSld'), 'bg');
      if (!part || !bg) continue;
      const fill = this.slide.theme.fill(kid(bg, 'bgPr'), part) ?? this.slide.theme.styleFill(kid(bg, 'bgRef')) ?? this.plainRef(kid(bg, 'bgRef'));
      if (fill) this.fillShape([{ steps: [['M', 0, 0], ['L', w, 0], ['L', w, h], ['L', 0, h], ['Z']], fill: true, stroke: false }], fill, { x: 0, y: 0, w, h });
      return;
    }
  }

  private plainRef(ref: Element | null): Fill | undefined {
    const color = this.slide.theme.color(ref);
    return color && { kind: 'solid', color };
  }

  /** Fill outlines whose origin is the current one. */
  private fillShape(outlines: Outline[], fill: Fill, { w, h }: Rect) {
    const { ctx } = this;
    if (!ctx || fill.kind === 'none') return;
    for (const outline of outlines) {
      if (!outline.fill) continue;
      trace(ctx, outline.steps);
      if (fill.kind === 'picture') {
        ctx.save();
        ctx.clip('evenodd');
        this.picture(fill, w, h);
        ctx.restore();
        continue;
      }
      if (fill.kind === 'solid') ctx.fillStyle = css(fill.color);
      else {
        const a = (fill.angle * Math.PI) / 180;
        const [dx, dy] = [Math.cos(a), Math.sin(a)];
        const reach = (Math.abs(w * dx) + Math.abs(h * dy)) / 2;
        const paint = fill.round
          ? ctx.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, Math.hypot(w, h) / 2)
          : ctx.createLinearGradient(w / 2 - dx * reach, h / 2 - dy * reach, w / 2 + dx * reach, h / 2 + dy * reach);
        for (const [at, color] of fill.stops) paint.addColorStop(at, css(color));
        ctx.fillStyle = paint;
      }
      ctx.fill('evenodd');
    }
  }

  private picture({ el, part }: { el: Element; part: Part }, w: number, h: number) {
    const ctx = this.ctx!;
    const blip = kid(el, 'blip');
    const svg = Array.from(blip?.getElementsByTagName('asvg:svgBlip') ?? [])[0];
    const image = [blip, svg].map((b) => this.pictures.get(part.links.get(b?.getAttribute('r:embed') ?? '') ?? '')).find((i) => i);
    if (!image) {
      ctx.fillStyle = MISSING;
      ctx.fillRect(0, 0, w, h);
      return;
    }
    const alpha = kid(blip, 'alphaModFix');
    if (alpha) ctx.globalAlpha *= Number(alpha.getAttribute('amt') ?? 100000) / 100000;
    const tile = kid(el, 'tile');
    if (tile) {
      const [tw, th] = [image.width * 0.75 * (Number(tile.getAttribute('sx') ?? 100000) / 100000), image.height * 0.75 * (Number(tile.getAttribute('sy') ?? 100000) / 100000)];
      if (tw > 1 && th > 1 && (w / tw) * (h / th) < 5000) {
        for (let y = 0; y < h; y += th) for (let x = 0; x < w; x += tw) ctx.drawImage(image, x, y, tw, th);
        return;
      }
    }
    const cut = (from: Element | null) => ['l', 't', 'r', 'b'].map((k) => Number(from?.getAttribute(k) ?? 0) / 100000);
    const [fl, ft, fr, fb] = cut(kid(kid(el, 'stretch'), 'fillRect'));
    const [l, t, r, b] = cut(kid(el, 'srcRect'));
    const [x, y, fw, fh] = [w * fl, h * ft, w * (1 - fl - fr), h * (1 - ft - fb)];
    const [iw, ih] = [fw / Math.max(0.01, 1 - l - r), fh / Math.max(0.01, 1 - t - b)];
    ctx.drawImage(image, x - l * iw, y - t * ih, iw, ih);
  }

  /** `lines` holds the `a:ln` elements that apply, nearest first. */
  private strokeShape(outlines: Outline[], lines: (Element | null)[], ref: Element | null) {
    const { ctx } = this;
    if (!ctx) return;
    const { theme } = this.slide;
    const themed = theme.styleLine(ref);
    const all = [...lines, themed];
    let fill: Fill | undefined;
    for (const ln of lines) fill ??= theme.fill(ln, this.part);
    fill ??= theme.fill(themed, this.part, theme.color(ref));
    if (!fill || fill.kind === 'none' || fill.kind === 'picture') return;
    const width = Math.max(0.4, Number(attrOf(all, 'w') ?? 9525) / EMU);
    ctx.strokeStyle = ctx.fillStyle = css(fill.kind === 'solid' ? fill.color : fill.stops[0][1]);
    ctx.lineWidth = width;
    ctx.lineJoin = all.some((ln) => kid(ln, 'miter')) ? 'miter' : 'round';
    const dash = all.map((ln) => kid(ln, 'prstDash')).find((d) => d)?.getAttribute('val') ?? 'solid';
    const beat = DASHES[dash] ?? [];
    ctx.setLineDash(beat.map((v) => v * width));
    for (const outline of outlines) {
      if (!outline.stroke) continue;
      trace(ctx, outline.steps);
      ctx.stroke();
    }
    ctx.setLineDash([]);
    for (const outline of outlines) {
      const ends = outline.stroke ? endsOf(outline.steps) : null;
      if (!ends) continue;
      for (const [name, at] of [['headEnd', ends.head], ['tailEnd', ends.tail]] as const) {
        const end = all.map((ln) => kid(ln, name)).find((e) => e);
        if (end) this.arrowHead(end, at, width);
      }
    }
  }

  private arrowHead(end: Element, [x, y, fromX, fromY]: number[], width: number) {
    const ctx = this.ctx!;
    const type = end.getAttribute('type') ?? 'none';
    if (type === 'none') return;
    const size = (v: string | null) => ({ sm: 2, med: 3, lg: 5 })[v ?? 'med'] ?? 3;
    const unit = Math.max(width, 1.5);
    const [long, half] = [size(end.getAttribute('len')) * unit, (size(end.getAttribute('w')) * unit) / 2];
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(Math.atan2(y - fromY, x - fromX));
    ctx.beginPath();
    if (type === 'oval') ctx.ellipse(0, 0, long / 2, half, 0, 0, Math.PI * 2);
    else if (type === 'diamond') {
      for (const [px, py] of [[-long / 2, 0], [0, -half], [long / 2, 0], [0, half]]) ctx.lineTo(px, py);
    } else {
      for (const [px, py] of [[-long, -half], [0, 0], [-long, half]]) ctx.lineTo(px, py);
      if (type === 'stealth') ctx.lineTo(-long * 0.6, 0);
    }
    if (type === 'arrow') ctx.stroke();
    else {
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  }
}

const DASHES: Record<string, number[]> = {
  dot: [1, 3], sysDot: [1, 1], dash: [4, 3], sysDash: [3, 1], lgDash: [8, 3], dashDot: [4, 3, 1, 3], sysDashDot: [3, 1, 1, 1],
  lgDashDot: [8, 3, 1, 3], lgDashDotDot: [8, 3, 1, 3, 1, 3], sysDashDotDot: [3, 1, 1, 1, 1, 1],
};

function textRect(box: Rect, shape: Shape): Rect {
  const [l, t, r, b] = shape.text;
  return { x: box.x + l, y: box.y + t, w: r - l, h: b - t };
}

interface SlideParts {
  slide: Part;
  layout: Part | null;
  master: Part | null;
  theme: Theme;
}

/** "Medium Style 2", the look a new table gets. PowerPoint knows it by heart and may leave it out of the file. */
const MEDIUM_2: Record<string, string> = {
  '{073A0DAA-6AF3-43AB-8588-CEC1D06C72B9}': 'dk1',
  '{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}': 'accent1',
  '{21E4AEA4-8DFA-4A89-87EB-49C32662AFE0}': 'accent2',
  '{F5AB1C69-6EDB-4FF4-983F-18BD219EF322}': 'accent3',
  '{00A15C55-8517-42AA-B614-E9B94910E393}': 'accent4',
  '{7DF18680-E054-41AD-8BC1-D1AEF772440D}': 'accent5',
  '{93296810-A885-4BE3-A3E7-6D5BEEA58F35}': 'accent6',
};

function builtInTableStyle(id: string): Element | null {
  const main = MEDIUM_2[id];
  if (!main) return null;
  const color = (name: string, tint = '') => `<a:solidFill><a:schemeClr val="${name}">${tint}</a:schemeClr></a:solidFill>`;
  const fill = (tint?: number) => `<a:fill>${color(main, tint ? `<a:tint val="${tint}"/>` : '')}</a:fill>`;
  const line = (side: string, w = 12700) => `<a:${side}><a:ln w="${w}">${color('lt1')}</a:ln></a:${side}>`;
  const strong = (name: string, borders = '') =>
    `<a:${name}><a:tcTxStyle b="on"><a:schemeClr val="lt1"/></a:tcTxStyle><a:tcStyle><a:tcBdr>${borders}</a:tcBdr>${fill()}</a:tcStyle></a:${name}>`;
  const xml = `<a:tblStyle xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:wholeTbl><a:tcTxStyle><a:fontRef idx="minor"/><a:schemeClr val="dk1"/></a:tcTxStyle><a:tcStyle><a:tcBdr>${['left', 'right', 'top', 'bottom', 'insideH', 'insideV'].map((s) => line(s)).join('')}</a:tcBdr>${fill(20000)}</a:tcStyle></a:wholeTbl><a:band1H><a:tcStyle>${fill(40000)}</a:tcStyle></a:band1H>${strong('firstCol')}${strong('lastCol')}${strong('lastRow', line('top', 38100))}${strong('firstRow', line('bottom', 38100))}</a:tblStyle>`;
  return new DOMParser().parseFromString(xml, 'application/xml').documentElement;
}

const MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', jfif: 'image/jpeg', gif: 'image/gif', svg: 'image/svg+xml', bmp: 'image/bmp', webp: 'image/webp',
};
const typeOf = (path: string) => MIME[path.split('.').pop()?.toLowerCase() ?? ''];

class Deck {
  readonly width: number;
  readonly height: number;
  readonly slides: string[];
  readonly defaultText: Element | null;
  readonly tableStyles: Element[];
  readonly measure = measureWith(document.createElement('canvas').getContext('2d')!);
  private readonly parts = new Map<string, Part>();
  private readonly images = new Map<string, Promise<HTMLImageElement | null>>();
  private readonly urls: string[] = [];

  constructor(readonly file: OfficeFile) {
    const deck = openPart(file, 'ppt/presentation.xml');
    const size = kid(deck.root, 'sldSz');
    this.width = Number(size?.getAttribute('cx') ?? 9144000) / EMU;
    this.height = Number(size?.getAttribute('cy') ?? 6858000) / EMU;
    this.defaultText = kid(deck.root, 'defaultTextStyle');
    this.slides = kids(kid(deck.root, 'sldIdLst'), 'sldId')
      .map((id) => deck.links.get(id.getAttribute('r:id') ?? '') ?? '')
      .filter((path) => file.has(path) && file.xml(path).documentElement.getAttribute('show') !== '0');
    const styles = [...deck.links.values()].find((path) => /tableStyles\.xml$/.test(path));
    this.tableStyles = styles && file.has(styles) ? kids(file.xml(styles).documentElement, 'tblStyle') : [];
  }

  part(path: string): Part {
    let found = this.parts.get(path);
    if (!found) this.parts.set(path, (found = openPart(this.file, path)));
    return found;
  }

  private next(part: Part | null, kind: RegExp): Part | null {
    const path = [...(part?.links.values() ?? [])].find((p) => kind.test(p) && this.file.has(p));
    return path ? this.part(path) : null;
  }

  open(path: string): SlideParts {
    const slide = openPart(this.file, path);
    const layout = this.next(slide, /slideLayouts\/[^/]+\.xml$/);
    const master = this.next(layout, /slideMasters\/[^/]+\.xml$/);
    const override = (part: Part | null) => kid(kid(part?.root, 'clrMapOvr'), 'overrideClrMapping');
    const theme = new Theme(this.next(master, /theme\/[^/]+\.xml$/), [kid(master?.root, 'clrMap'), override(layout), override(slide)]);
    return { slide, layout, master, theme };
  }

  /** Every picture the slide can reach, decoded. Kinds a browser cannot show are left out. */
  async pictures({ slide, layout, master, theme }: SlideParts): Promise<Pictures> {
    const drawings = [...slide.links.values()].filter((p) => /diagrams\/drawing[^/]*\.xml$/.test(p) && this.file.has(p)).map((p) => this.part(p));
    const paths = [slide, layout, master, theme.part, ...drawings].flatMap((part) => [...(part?.links.values() ?? [])]);
    const found: Pictures = new Map();
    await Promise.all(
      [...new Set(paths)].map(async (path) => {
        if (!typeOf(path) || !this.file.has(path)) return;
        const image = await (this.images.get(path) ?? this.images.set(path, this.decode(path)).get(path)!);
        if (image) found.set(path, image);
      })
    );
    return found;
  }

  private async decode(path: string): Promise<HTMLImageElement | null> {
    const url = URL.createObjectURL(new Blob([this.file.bytes(path) as BlobPart], { type: typeOf(path) }));
    this.urls.push(url);
    const image = new Image();
    image.src = url;
    try {
      await image.decode();
      return image;
    } catch {
      return null;
    }
  }

  close() {
    this.urls.forEach((url) => URL.revokeObjectURL(url));
    this.images.clear();
    this.parts.clear();
  }
}

const WIDE_END = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]$/;

/**
 * Find the sentences of each passage. The file says which lines belong together, so nothing has to be guessed
 * from their positions: the lines are read as one long line, then every character goes back to where it was drawn.
 */
function readPassages(passages: TextRun[][][]): PageText {
  const page: PageText = { glyphs: [], spans: [] };
  let line = 0;
  for (const lines of passages) {
    const laid: { from: number; dx: number; dy: number; line: number }[] = [];
    const runs: TextRun[] = [];
    let x = 0;
    let before = '';
    for (const row of lines) {
      const base = row[0].transform[5];
      const text = row.map((run) => run.str).join('');
      if (before && !WIDE_END.test(before) && !WIDE_END.test(Array.from(text)[0] ?? '') && !/-$/.test(before)) x += row[0].transform[0] * 0.3;
      let end: number | undefined;
      for (const run of row) {
        const [a, b, c, d, e, f] = run.transform;
        const stacked = end !== undefined && e < end - a * 0.5;
        if (end !== undefined && !stacked) x += e - end;
        const y = stacked || Math.abs(f - base) > a * 1.5 ? 0 : f - base;
        laid.push({ from: x, dx: e - x, dy: f - y, line });
        runs.push({ ...run, transform: [a, b, c, d, x, y] });
        x += run.width;
        end = e + run.width;
      }
      before = text;
      line++;
    }
    const { glyphs, spans } = readPage(runs, glyphWidth);
    const at = page.glyphs.length;
    let k = 0;
    for (const g of glyphs) {
      while (k + 1 < laid.length && laid[k + 1].from <= g.x + g.w / 2) k++;
      page.glyphs.push({ ...g, x: g.x + laid[k].dx, y: g.y + laid[k].dy, line: laid[k].line });
    }
    for (const s of spans) page.spans.push({ from: s.from + at, to: s.to + at });
  }
  return page;
}

function toDocPage(deck: Deck, path: string): DocPage {
  const slide = deck.open(path);
  const { width, height } = deck;
  return {
    width,
    height,
    draw(canvas, scale, region = [0, 0, width, height]) {
      const [x, y, w, h] = region;
      canvas.width = Math.round(w * scale);
      canvas.height = Math.round(h * scale);
      let cancelled = false;
      const paint = async () => {
        const pictures = await deck.pictures(slide);
        const ctx = canvas.getContext('2d');
        if (cancelled || !ctx) return;
        ctx.setTransform(scale, 0, 0, scale, -x * scale, -y * scale);
        new SlidePainter(deck, slide, ctx, pictures).paint();
      };
      return { done: paint(), cancel: () => void (cancelled = true) };
    },
    async text() {
      const painter = new SlidePainter(deck, slide, null, new Map());
      painter.paint();
      return readPassages(painter.passages);
    },
  };
}

export async function openPptx(bytes: ArrayBuffer): Promise<LectureDoc> {
  const deck = new Deck(openOffice(bytes));
  return {
    pageCount: deck.slides.length,
    page: async (number) => toDocPage(deck, deck.slides[number - 1]),
    close: () => deck.close(),
  };
}
