import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import type { PDFPageProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { DocPage, LectureDoc } from './lectureDoc.js';
import { glyphWidth, readPage, type PageText, type TextRun } from './lectureText.js';
import { recognizePage } from './ocr.js';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

const assets = new URL('pdfjs/', document.baseURI).href;

/** A scan may still carry a page number or a stamp as real text. */
const MIN_LETTERS = 12;

async function readText(page: PDFPageProxy) {
  const { transform } = page.getViewport({ scale: 1 });
  const content = await page.getTextContent();
  const runs = content.items.flatMap((item): TextRun[] =>
    'str' in item
      ? [{ str: item.str, width: item.width, transform: pdfjs.Util.transform(transform, item.transform) }]
      : []
  );
  return readPage(runs, glyphWidth);
}

const letters = (text: PageText) => text.glyphs.filter((g) => /[\p{L}\p{N}]/u.test(g.c)).length;

function toDocPage(page: PDFPageProxy, file: string): DocPage {
  const { width, height } = page.getViewport({ scale: 1 });
  const doc: DocPage = {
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
    async text(onSlow) {
      const own = await readText(page);
      if (letters(own) >= MIN_LETTERS) return own;
      const seen = await recognizePage(file, page.pageNumber, doc, onSlow);
      return letters(seen) > letters(own) ? seen : own;
    },
  };
  return doc;
}

export async function openPdf(bytes: ArrayBuffer, file: string): Promise<LectureDoc> {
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
    page: async (number) => toDocPage(await pdf.getPage(number), file),
    close: () => void task.destroy(),
  };
}
