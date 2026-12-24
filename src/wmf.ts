import { textOp, type Op } from './docxMath.js';
import { plainSymbol } from './docxStyle.js';
import { fontFamily, type Font, type Measure } from './office.js';

/** Records that only set state we do not need. */
const QUIET = new Set([0x0000, 0x001e, 0x0127, 0x0102, 0x0103, 0x0104, 0x0106, 0x0107, 0x0201, 0x0626, 0x0035, 0x0416, 0x012c, 0x0142, 0x0231, 0x020a, 0x0108, 0x00f7, 0x0234]);
const EXTRA: Record<string, string> = { K: '…', L: '⋯', M: '⋮', N: '⋰', O: '⋱', r: '→', h: 'ℏ', l: 'ℓ' };

type Tool = { font: Font; symbol: string; charset: number } | { pen: string | null; thick: number } | { brush: string | null } | null;

const colorAt = (v: DataView, at: number) =>
  `#${[0, 1, 2].map((i) => v.getUint8(at + i).toString(16).padStart(2, '0')).join('')}`;

/**
 * Read an old Windows drawing, which is how equation editors store what a formula looks like.
 * Handles text and straight lines; gives null for anything richer, so the caller can say it is missing.
 */
export function readWmf(bytes: Uint8Array, w: number, h: number, measure: Measure): Op[] | null {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = v.getUint32(0, true) === 0x9ac6cdd7 ? 22 : 0;
  at += v.getUint16(at + 2, true) * 2;
  let [ox, oy, ex, ey] = [0, 0, 0, 0];
  let [x, y] = [0, 0];
  let align = 0;
  let color = '#000000';
  let font: Extract<Tool, { font: Font }> | null = null;
  let pen: Extract<Tool, { pen: string | null }> = { pen: '#000000', thick: 0 };
  let brush: string | null = null;
  const tools: Tool[] = [];
  const keep = (tool: Tool) => {
    const free = tools.indexOf(null);
    if (free < 0) tools.push(tool);
    else tools[free] = tool;
  };
  const texts: Extract<Op, { k: 'text' }>[] = [];
  const lines: Op[] = [];
  const px = (n: number) => ((n - ox) * w) / ex;
  const py = (n: number) => ((n - oy) * h) / ey;

  const write = (tx: number, ty: number, raw: Uint8Array, steps: number[]) => {
    if (!font) return;
    const size = Math.abs((font.font.size * h) / ey);
    const face: Font = { ...font.font, size };
    if (align & 1) [tx, ty] = [x, y];
    const text = font.charset === 134 ? new TextDecoder('gbk').decode(raw) : Array.from(raw, (b) => String.fromCharCode(b)).join('');
    let cx = tx;
    let used = 0;
    const base = py(ty) + ((align & 0x18) === 0x18 ? 0 : size * 0.86);
    for (const c of text) {
      const shown = font.symbol ? (/extra/i.test(font.symbol) ? (EXTRA[c] ?? c) : plainSymbol(c, font.symbol)) : c;
      const own = measure(shown, face);
      const wide = font.charset === 134 && c.charCodeAt(0) > 127 ? 2 : 1;
      const step = steps.length ? steps.slice(used, used + wide).reduce((s, n) => s + n, 0) : (own * ex) / w;
      used += wide;
      if (c.trim()) texts.push(textOp(shown, face, color, own, px(cx), base) as Extract<Op, { k: 'text' }>);
      cx += step;
    }
    if (align & 1) x = cx;
  };

  while (at + 6 <= bytes.length) {
    const length = v.getUint32(at, true) * 2;
    const kind = v.getUint16(at + 4, true);
    if (!kind || length < 6) break;
    const p = at + 6;
    const s16 = (i: number) => v.getInt16(p + i * 2, true);
    const points = (from: number, n: number) => Array.from({ length: n }, (_, i): [number, number] => [px(s16(from + i * 2)), py(s16(from + i * 2 + 1))]);
    const thick = () => Math.max(0.4, (pen.thick * w) / ex);
    if (kind === 0x020b) [oy, ox] = [s16(0), s16(1)];
    else if (kind === 0x020c) [ey, ex] = [s16(0), s16(1)];
    else if (kind === 0x0214) [y, x] = [s16(0), s16(1)];
    else if (kind === 0x0213) {
      const [ny, nx] = [s16(0), s16(1)];
      if (pen.pen) lines.push({ k: 'path', x: 0, y: 0, points: [[px(x), py(y)], [px(nx), py(ny)]], line: pen.pen, thick: thick() });
      [x, y] = [nx, ny];
    } else if (kind === 0x0325 || kind === 0x0324) {
      const pts = points(1, s16(0));
      if (kind === 0x0324) pts.push(pts[0]);
      lines.push({ k: 'path', x: 0, y: 0, points: pts, line: pen.pen ?? undefined, thick: thick(), fill: kind === 0x0324 ? (brush ?? undefined) : undefined });
    } else if (kind === 0x0209) color = colorAt(v, p);
    else if (kind === 0x012e) align = v.getUint16(p, true);
    else if (kind === 0x02fb) {
      const name = Array.from(bytes.subarray(p + 18, at + length), (b) => String.fromCharCode(b)).join('').split('\0')[0];
      const charset = v.getUint8(p + 13);
      const symbol = charset === 2 || /^symbol|mt extra/i.test(name) ? name : '';
      const family = symbol ? '"Cambria Math", "STIX Two Math", "Times New Roman", "Apple Symbols", "Segoe UI Symbol", serif' : fontFamily(charset === 134 ? '宋体' : name);
      keep({ symbol, charset, font: { family, size: Math.abs(s16(0)), bold: s16(4) >= 600, italic: v.getUint8(p + 10) !== 0 } });
    } else if (kind === 0x02fa) keep({ pen: s16(0) === 5 ? null : colorAt(v, p + 6), thick: s16(1) });
    else if (kind === 0x02fc) keep({ brush: s16(0) === 1 ? null : colorAt(v, p + 2) });
    else if (kind === 0x012d) {
      const tool = tools[v.getUint16(p, true)];
      if (tool && 'font' in tool) font = tool;
      else if (tool && 'pen' in tool) pen = tool;
      else if (tool && 'brush' in tool) brush = tool.brush;
    } else if (kind === 0x01f0) tools[v.getUint16(p, true)] = null;
    else if (kind === 0x0a32 || kind === 0x0521) {
      if (!ex || !ey) return null;
      if (kind === 0x0a32) {
        const n = s16(2);
        const start = p + 8 + (s16(3) & 6 ? 8 : 0);
        const end = start + n + (n % 2);
        const steps = at + length >= end + n * 2 ? Array.from({ length: n }, (_, i) => v.getInt16(end + i * 2, true)) : [];
        write(s16(1), s16(0), bytes.subarray(start, start + n), steps);
      } else {
        const n = s16(0);
        const tail = 1 + (n + (n % 2)) / 2;
        write(s16(tail + 1), s16(tail), bytes.subarray(p + 2, p + 2 + n), []);
      }
    } else if (!QUIET.has(kind)) return null;
    at += length;
  }
  if (!ex || !ey || (!texts.length && !lines.length)) return null;
  // Equation editors write a formula in their own order; put it back into reading order.
  const row = (op: Op) => Math.round(op.y / 9);
  return [...lines, ...texts.sort((a, b) => row(a) - row(b) || a.x - b.x)];
}
