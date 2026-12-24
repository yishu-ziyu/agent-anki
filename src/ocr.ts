import type { Worker } from 'tesseract.js';
import { ipc } from './ipc.js';
import type { DocPage } from './lectureDoc.js';
import { CJK, glyphWidth, readPage, type PageText, type TextRun } from './lectureText.js';
import { fromTesseract, fromVision, toRuns, type OcrLine } from './ocrText.js';

const LONG_SIDE = 2000;
const IDLE_MS = 60_000;
const BOTH = 'chi_sim+eng';
const assets = new URL('tesseract/', document.baseURI).href;
// The smallest module with a vector instruction in it: old Safari versions refuse it.
const VECTORS = [0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11];
const onMac = /Mac/.test(navigator.userAgent);

let worker: Promise<Worker> | null = null;
let loaded = '';
let idle = 0;
/** Files whose pages turned out to be in English only; the Chinese reader does worse on those. */
const english = new Set<string>();

async function startWorker() {
  const { createWorker } = await import('tesseract.js');
  const kind = WebAssembly.validate(new Uint8Array(VECTORS)) ? '-simd' : '';
  return createWorker([], 1, {
    workerPath: `${assets}worker.min.js`,
    corePath: `${assets}tesseract-core${kind}-lstm.wasm.js`,
    langPath: assets.replace(/\/$/, ''),
    workerBlobURL: false,
    cacheMethod: 'none',
  });
}

async function read(canvas: HTMLCanvasElement, langs: string) {
  const engine = await (worker ??= startWorker());
  if (loaded !== langs) {
    await engine.reinitialize(langs, 1);
    await engine.setParameters({
      tessedit_pageseg_mode: '3' as never,
      // Sauvola: each spot is compared with its surroundings, so shadows on a photo do not swallow text.
      thresholding_method: '2',
    });
    loaded = langs;
  }
  return (await engine.recognize(canvas, {}, { blocks: true, text: true })).data;
}

function stopWorker() {
  const old = worker;
  worker = null;
  loaded = '';
  void old?.then((w) => w.terminate()).catch(() => {});
}

async function withTesseract(canvas: HTMLCanvasElement, file: string): Promise<OcrLine[]> {
  window.clearTimeout(idle);
  try {
    let found = await read(canvas, english.has(file) ? 'eng' : BOTH);
    if (loaded === 'eng' && found.confidence < 75) {
      english.delete(file);
      found = await read(canvas, BOTH);
    }
    const letters = Array.from(found.text).filter((c) => /\p{L}/u.test(c));
    if (loaded === BOTH && letters.length > 40 && letters.filter((c) => CJK.test(c)).length < letters.length * 0.1) {
      const again = await read(canvas, 'eng');
      if (again.confidence >= found.confidence) {
        english.add(file);
        found = again;
      }
    }
    return fromTesseract(found.blocks ?? []);
  } catch (err) {
    stopWorker();
    throw err;
  } finally {
    idle = window.setTimeout(stopWorker, IDLE_MS);
  }
}

async function withVision(canvas: HTMLCanvasElement): Promise<OcrLine[] | null> {
  if (!onMac) return null;
  const image = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/jpeg', 0.92));
  if (!image) return null;
  try {
    const lines = await ipc.recognizePicture(image, canvas.width, canvas.height);
    return lines && fromVision(lines, glyphWidth);
  } catch {
    return null;
  }
}

/** Whether anything is printed on the page at all, judged from a small copy of it. */
function isBlankPage(canvas: HTMLCanvasElement) {
  const small = document.createElement('canvas');
  small.width = small.height = 64;
  const ctx = small.getContext('2d', { willReadFrequently: true });
  if (!ctx) return false;
  ctx.drawImage(canvas, 0, 0, 64, 64);
  const { data } = ctx.getImageData(0, 0, 64, 64);
  let min = 255;
  let max = 0;
  for (let i = 0; i < data.length; i += 4) {
    min = Math.min(min, data[i + 1]);
    max = Math.max(max, data[i + 1]);
  }
  return max - min < 8;
}

type Picture = Pick<DocPage, 'width' | 'height' | 'draw'>;

async function recognizeNow(file: string, page: Picture): Promise<TextRun[]> {
  const canvas = document.createElement('canvas');
  const scale = LONG_SIDE / Math.max(page.width, page.height);
  await page.draw(canvas, scale).done;
  if (isBlankPage(canvas)) return [];
  const lines = (await withVision(canvas)) ?? (await withTesseract(canvas, file));
  return toRuns(lines, scale);
}

interface Job {
  number: number;
  run(): Promise<void>;
}

const waiting: Job[] = [];
let busy = false;
let onScreen = 1;

/** Tell the recogniser which page is being looked at, so that one goes first. */
export const lookingAt = (number: number) => {
  onScreen = number;
};

function nextJob() {
  let best = 0;
  const far = (job: Job) => Math.abs(job.number - onScreen);
  waiting.forEach((job, i) => {
    if (far(job) < far(waiting[best])) best = i;
  });
  return waiting.splice(best, 1)[0];
}

async function work() {
  if (busy) return;
  busy = true;
  while (waiting.length) await nextJob().run();
  busy = false;
}

const asked = new Map<string, Promise<TextRun[]>>();

/**
 * The text on a page that is only a picture. Each page is recognised once and kept on disk;
 * `onStart` is called when it was not kept yet and will take a few seconds.
 */
export function recognize(file: string, number: number, page: Picture, onStart?: () => void): Promise<TextRun[]> {
  const key = `${file}/${number}`;
  let result = asked.get(key);
  if (!result) {
    result = (async () => {
      const kept = await ipc.readPageText(file, number).catch(() => null);
      if (kept) return kept;
      onStart?.();
      const runs = await new Promise<TextRun[]>((resolve, reject) => {
        waiting.push({ number, run: () => recognizeNow(file, page).then(resolve, reject) });
        void work();
      });
      void ipc.savePageText(file, number, runs).catch(() => {});
      return runs;
    })();
    asked.set(key, result);
    result.catch(() => {}).finally(() => asked.delete(key));
  } else onStart?.();
  return result;
}

export const recognizePage = async (...args: Parameters<typeof recognize>): Promise<PageText> =>
  readPage(await recognize(...args), glyphWidth);
