import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import type { PDFPageProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { DocPage, LectureDoc } from './lectureDoc.js';
import { readPage, type TextRun } from './lectureText.js';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

const assets = new URL('pdfjs/', document.baseURI).href;

const widths = new Map<string, number>();
let ruler: CanvasRenderingContext2D | null = null;

function widthOf(c: string) {
  let w = widths.get(c);
  if (w === undefined) {
    ruler ??= document.createElement('canvas').getContext('2d');
    if (!ruler) return 1;
    ruler.font = '100px serif';
    w = ruler.measureText(c).width / 100;
    widths.set(c, w);
  }
  return w;
}

async function readText(page: PDFPageProxy) {
  const { transform } = page.getViewport({ scale: 1 });
  const content = await page.getTextContent();
  const runs = content.items.flatMap((item): TextRun[] =>
    'str' in item
      ? [{ str: item.str, width: item.width, transform: pdfjs.Util.transform(transform, item.transform) }]
      : []
  );
  return readPage(runs, widthOf);
}

function toDocPage(page: PDFPageProxy): DocPage {
  const { width, height } = page.getViewport({ scale: 1 });
  return {
    width,
    height,
    draw(canvas, scale, region = [0, 0, width, height]) {
      const [x, y, w, h] = region;
      canvas.width = Math.round(w * scale);
      canvas.height = Math.round(h * scale);
      const viewport = page.getViewport({ scale, offsetX: -x * scale, offsetY: -y * scale });
      const task = page.render({ canvas, viewport });
      return { done: task.promise, cancel: () => task.cancel() };
    },
    text: () => readText(page),
  };
}

export async function openPdf(bytes: ArrayBuffer): Promise<LectureDoc> {
  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    cMapUrl: `${assets}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${assets}standard_fonts/`,
    wasmUrl: `${assets}wasm/`,
  });
  const pdf = await task.promise;
  return {
    pageCount: pdf.numPages,
    page: async (number) => toDocPage(await pdf.getPage(number)),
    close: () => void task.destroy(),
  };
}
