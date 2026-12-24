import type { DocPage } from './lectureDoc.js';
import { spanBoxes, type Box, type PageText } from './lectureText.js';
import type { Line } from './recite.js';

/** Taller than this, in lines of text, it is a chart rather than a formula. */
const MOST_LINES = 5;

/**
 * Formulas are often printed as pictures right under the sentence that explains them, and give
 * the answer away. This finds such a picture under each line: ink where the page has no text.
 */
export async function picturesUnder(page: DocPage, text: PageText, lines: Line[]): Promise<(Box | null)[]> {
  const canvas = document.createElement('canvas');
  await page.draw(canvas, 1).done;
  const { width, height } = canvas;
  const pixels = canvas.getContext('2d')?.getImageData(0, 0, width, height).data;
  if (!pixels) return lines.map(() => null);
  const written = text.spans.flatMap((s) => spanBoxes(text.glyphs, s));
  const inkIn = (x0: number, y0: number, x1: number, y1: number): Box | null => {
    let [left, top, right, bottom, count] = [x1, y1, x0, y0, 0];
    for (let y = Math.max(0, Math.ceil(y0)); y < Math.min(height, y1); y++)
      for (let x = Math.max(0, Math.ceil(x0)); x < Math.min(width, x1); x++) {
        const at = (y * width + x) * 4;
        if (pixels[at] * 0.3 + pixels[at + 1] * 0.59 + pixels[at + 2] * 0.11 > 150) continue;
        count++;
        [left, right] = [Math.min(left, x), Math.max(right, x)];
        [top, bottom] = [Math.min(top, y), Math.max(bottom, y)];
      }
    return count > 40 ? { x: left - 4, y: top - 4, w: right - left + 9, h: bottom - top + 9 } : null;
  };
  return lines.map((line) => {
    const boxes = spanBoxes(text.glyphs, line.span);
    const last = boxes[boxes.length - 1];
    const from = last.y + last.h * 1.15;
    const next = written.filter((b) => b.y > last.y + last.h * 0.5).map((b) => b.y - b.h * 0.15);
    const to = Math.min(...next, height * 0.93);
    if (to - from < last.h * 0.8) return null;
    const ink = inkIn(width * 0.05, from, width * 0.95, to);
    return ink && ink.h > last.h * 0.6 && ink.h < last.h * MOST_LINES && ink.w > last.h * 2 ? ink : null;
  });
}
