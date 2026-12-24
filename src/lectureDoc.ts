import type { PageText } from './lectureText.js';
import type { Region } from './types.js';

/** One page of any kind of lecture. Sizes and text positions share one unit, "points", with y growing downwards. */
export interface DocPage {
  width: number;
  height: number;
  /** Paint the page, or only `region` of it, at `scale` pixels per point. Sets the canvas size itself. */
  draw(canvas: HTMLCanvasElement, scale: number, region?: Region): { done: Promise<void>; cancel(): void };
  /** `onSlow` is called when the text has to be recognised from the picture first. */
  text(onSlow?: () => void): Promise<PageText>;
}

/** Everything the lecture page needs from a file. A new file type only has to provide this. */
export interface LectureDoc {
  pageCount: number;
  page(number: number): Promise<DocPage>;
  close(): void;
}

type Opener = (bytes: ArrayBuffer, file: string) => Promise<LectureDoc>;

const photo = async () => (await import('./photo.js')).openPhoto;

const OPENERS: Record<string, () => Promise<Opener>> = {
  pdf: async () => (await import('./pdf.js')).openPdf,
  pptx: async () => (await import('./pptx.js')).openPptx,
  docx: async () => (await import('./docx.js')).openDocx,
  jpg: photo,
  jpeg: photo,
  png: photo,
  webp: photo,
};

export const LECTURE_TYPES = Object.keys(OPENERS);
/** Can be picked, so that the person is told how to convert them instead of finding them greyed out. */
export const OLD_LECTURE_TYPES = ['ppt', 'pps', 'doc'];

export async function openLecture(file: string, bytes: ArrayBuffer): Promise<LectureDoc> {
  const load = OPENERS[file.split('.').pop()?.toLowerCase() ?? ''];
  if (!load) throw new Error('还不认识这种文件。');
  return (await load())(bytes, file);
}
