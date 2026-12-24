import { strFromU8, unzipSync } from 'fflate';
import type { TextRun } from './lectureText.js';

/** An opened .pptx or .docx: a zip of XML parts that point at each other. */
export interface OfficeFile {
  has(path: string): boolean;
  bytes(path: string): Uint8Array;
  xml(path: string): Document;
  /** Relationship id to the full path (or URL) it points at. */
  links(path: string): Map<string, string>;
}

const resolvePath = (from: string, target: string) => {
  if (/^[a-z]+:/i.test(target)) return target;
  if (target.startsWith('/')) return target.slice(1);
  const parts = from.split('/').slice(0, -1);
  for (const step of target.split('/')) {
    if (step === '..') parts.pop();
    else if (step !== '.') parts.push(step);
  }
  return parts.join('/');
};

export function openOffice(data: ArrayBuffer): OfficeFile {
  const files = unzipSync(new Uint8Array(data));
  const bytes = (path: string) => {
    const found = files[path];
    if (!found) throw new Error(`文件里少了 ${path}`);
    return found;
  };
  const xml = (path: string) => new DOMParser().parseFromString(strFromU8(bytes(path)), 'application/xml');
  return {
    has: (path) => path in files,
    bytes,
    xml,
    links(path) {
      const at = path.lastIndexOf('/');
      const rels = `${path.slice(0, at + 1)}_rels/${path.slice(at + 1)}.rels`;
      if (!(rels in files)) return new Map();
      const all = Array.from(xml(rels).getElementsByTagName('Relationship'));
      return new Map(all.map((r) => [r.getAttribute('Id') ?? '', resolvePath(path, r.getAttribute('Target') ?? '')]));
    },
  };
}

export interface Font {
  family: string;
  /** Points. */
  size: number;
  bold?: boolean;
  italic?: boolean;
}

/** A stretch of text in one style. `\n` starts a new line inside the paragraph. */
export interface Piece {
  text: string;
  font: Font;
  color: string;
  underline?: boolean;
  /** Raise (positive) or lower the text, in points. */
  shift?: number;
}

export interface SetPiece extends Piece {
  x: number;
  width: number;
}

export interface SetLine {
  pieces: SetPiece[];
  width: number;
  /** Largest font size on the line. */
  size: number;
}

export type Measure = (text: string, font: Font) => number;

export const cssFont = (f: Font) => `${f.italic ? 'italic ' : ''}${f.bold ? '700 ' : ''}${f.size}px ${f.family}`;

export const measureWith = (ctx: CanvasRenderingContext2D): Measure => (text, font) => {
  ctx.font = cssFont(font);
  return ctx.measureText(text).width;
};

const NOT_FIRST = /^[，。、；：？！）》」』”’%,.;:?!)\]}…]/;
const NOT_LAST = /[（《「『“‘(\[{]$/;
/** Chinese may break between any two characters, other scripts only at spaces and hyphens. */
const UNITS = /\s+|[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]|[^\s\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef-]+-?|-/g;

/** Break styled text into lines no wider than `width`; `indent` moves the first line. */
export function setLines(pieces: Piece[], width: number, measure: Measure, indent = 0): SetLine[] {
  const lines: SetLine[] = [];
  let line: SetLine = { pieces: [], width: indent, size: 0 };
  const close = () => {
    const last = line.pieces[line.pieces.length - 1];
    if (last && /\s$/.test(last.text)) {
      last.text = last.text.trimEnd();
      last.width = measure(last.text, last.font);
      line.width = last.x + last.width;
    }
    lines.push(line);
    line = { pieces: [], width: 0, size: 0 };
  };
  const put = (piece: Piece, text: string, w: number) => {
    const last = line.pieces[line.pieces.length - 1];
    line.size = Math.max(line.size, piece.font.size);
    if (last && last.font === piece.font && last.color === piece.color && last.shift === piece.shift && last.underline === piece.underline) {
      last.text += text;
      last.width += w;
    } else line.pieces.push({ ...piece, text, x: line.width, width: w });
    line.width += w;
  };
  for (const piece of pieces) {
    piece.text.split('\n').forEach((part, i) => {
      if (i > 0) close();
      for (const unit of part.match(UNITS) ?? []) {
        const w = measure(unit, piece.font);
        const blank = !unit.trim();
        const start = line.pieces.length === 0;
        if (blank && start && lines.length) continue;
        if (!blank && !start && line.width + w > width + 0.5 && !NOT_FIRST.test(unit)) {
          const last = line.pieces[line.pieces.length - 1];
          const opener = NOT_LAST.exec(last.text)?.[0];
          if (opener && last.text.length > 1) {
            const back = measure(opener, last.font);
            last.text = last.text.slice(0, -1);
            last.width -= back;
            line.width -= back;
            const style: Piece = last;
            close();
            put({ ...style, text: opener }, opener, back);
          } else close();
        }
        if (w > width && Array.from(unit).length > 1) {
          for (const c of Array.from(unit)) {
            const cw = measure(c, piece.font);
            if (line.width + cw > width && line.pieces.length) close();
            put(piece, c, cw);
          }
        } else put(piece, unit, w);
      }
    });
  }
  close();
  return lines;
}

/** Paint one line and record where its words went, so they can be tapped. */
export function paintLine(ctx: CanvasRenderingContext2D | null, line: SetLine, x: number, baseline: number): TextRun[] {
  return line.pieces.map((p) => {
    const y = baseline - (p.shift ?? 0);
    if (ctx) {
      ctx.font = cssFont(p.font);
      ctx.fillStyle = p.color;
      ctx.fillText(p.text, x + p.x, y);
      if (p.underline) ctx.fillRect(x + p.x, y + p.font.size * 0.12, p.width, Math.max(0.5, p.font.size * 0.05));
    }
    return { str: p.text, width: p.width, transform: [p.font.size, 0, 0, -p.font.size, x + p.x, y] };
  });
}

/** Turn an Office font name into a list that has a fallback on Mac, Windows and Linux. */
export function fontFamily(name: string | null | undefined): string {
  const n = name ?? '';
  const serif = /宋|song|sun|仿宋|fangsong|楷|kai|times|serif|georgia|cambria|garamond|明|ming/i.test(n) && !/sans/i.test(n);
  const mono = /consol|courier|mono|menlo/i.test(n);
  const spare = mono
    ? 'Menlo, Consolas, monospace'
    : /楷|kai/i.test(n)
      ? '"Kaiti SC", STKaiti, KaiTi, "Noto Serif CJK SC", serif'
      : serif
        ? '"Songti SC", SimSun, "Noto Serif CJK SC", serif'
        : '"PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
  return n ? `"${n.replace(/"/g, '')}", ${spare}` : spare;
}
