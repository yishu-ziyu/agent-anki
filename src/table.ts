import type { Glyph, PageText, Span } from './lectureText.js';

interface Cell {
  x0: number;
  x1: number;
  h: number;
}

interface Row {
  y0: number;
  y1: number;
  h: number;
  cells: Cell[];
}

/** A gap this wide, in letter heights, parts two cells rather than two words. */
const GAP = 1.3;
/** Fewer rows than this are a heading beside its text, not a table. */
const FEWEST = 3;

function rowsOf(glyphs: Glyph[]): Row[] {
  const rows: { mid: number; h: number; on: Glyph[] }[] = [];
  for (const g of [...glyphs].sort((a, b) => a.y + a.h / 2 - b.y - b.h / 2)) {
    const mid = g.y + g.h / 2;
    const row = rows[rows.length - 1];
    if (row && mid - row.mid < Math.max(row.h, g.h) * 0.5) {
      row.on.push(g);
      if (g.h > row.h) Object.assign(row, { mid, h: g.h });
    } else rows.push({ mid, h: g.h, on: [g] });
  }
  return rows.map(({ h, on }) => {
    const cells: Cell[] = [];
    for (const g of on.sort((a, b) => a.x - b.x)) {
      const last = cells[cells.length - 1];
      if (last && g.x - last.x1 < h * GAP) Object.assign(last, { x1: Math.max(last.x1, g.x + g.w), h: Math.max(last.h, g.h) });
      else cells.push({ x0: g.x, x1: g.x + g.w, h: g.h });
    }
    // Small print on the same level belongs to a chart beside the text.
    const own = cells.filter((c) => c.h > h * 0.7);
    return { y0: Math.min(...on.map((g) => g.y)), y1: Math.max(...on.map((g) => g.y + g.h)), h, cells: own };
  });
}

const lined = (a: Cell, b: Cell, slack: number) =>
  Math.abs(a.x0 - b.x0) < slack || Math.abs(a.x1 - b.x1) < slack || Math.abs(a.x0 + a.x1 - b.x0 - b.x1) < slack * 2;

/**
 * The part of a page that is laid out as a table: rows of three or more cells standing in the same
 * columns. Two columns are left alone, since slides often set plain text that way.
 */
export function tableOn({ glyphs }: PageText): { y0: number; y1: number; x0: number; x1: number }[] {
  const wide = rowsOf(glyphs).filter((r) => r.cells.length >= 3);
  const inTable = wide.filter((row) => {
    const like = wide.filter(
      (o) => o !== row && row.cells.filter((c) => o.cells.some((d) => lined(c, d, row.h * 0.6))).length >= Math.max(2, row.cells.length * 0.5)
    );
    return like.length >= FEWEST - 1;
  });
  const tables: Row[][] = [];
  for (const row of inTable) {
    const last = tables[tables.length - 1];
    if (last && row.y0 - last[last.length - 1].y1 < row.h * 5) last.push(row);
    else tables.push([row]);
  }
  return tables
    .filter((t) => t.length >= FEWEST)
    .map((t) => ({
      y0: Math.min(...t.map((r) => r.y0)),
      y1: Math.max(...t.map((r) => r.y1)),
      x0: Math.min(...t.map((r) => r.cells[0].x0)),
      x1: Math.max(...t.map((r) => r.cells[r.cells.length - 1].x1)),
    }));
}

/** Whether most of a sentence stands inside a table, where it is a row of cells and not a sentence. */
export function inTable(tables: ReturnType<typeof tableOn>, { glyphs }: PageText, span: Span): boolean {
  const own = glyphs.slice(span.from, span.to);
  return tables.some(
    (t) =>
      own.filter((g) => {
        const [x, y] = [g.x + g.w / 2, g.y + g.h / 2];
        return x >= t.x0 && x <= t.x1 && y >= t.y0 && y <= t.y1;
      }).length >
      own.length / 2
  );
}
