import type { DocPage, LectureDoc } from './lectureDoc.js';
import { recognizePage } from './ocr.js';

const LONG_SIDE = 842;

async function toImage(bytes: ArrayBuffer) {
  const image = new Image();
  image.src = URL.createObjectURL(new Blob([bytes]));
  try {
    await image.decode();
  } catch {
    URL.revokeObjectURL(image.src);
    throw new Error('这张图片读不出来。');
  }
  return image;
}

/** A photo or a scan as a lecture of one page. The browser has already turned it upright from its EXIF data. */
export async function openPhoto(bytes: ArrayBuffer, file: string): Promise<LectureDoc> {
  const image = await toImage(bytes);
  const pixels = Math.max(image.naturalWidth, image.naturalHeight) / LONG_SIDE;
  const width = image.naturalWidth / pixels;
  const height = image.naturalHeight / pixels;
  const page: DocPage = {
    width,
    height,
    draw(canvas, scale, region = [0, 0, width, height]) {
      const [x, y, w, h] = region;
      canvas.width = Math.round(w * scale);
      canvas.height = Math.round(h * scale);
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(image, -x * scale, -y * scale, width * scale, height * scale);
      return { done: Promise.resolve(), cancel() {} };
    },
    text: (onSlow) => recognizePage(file, 1, page, onSlow),
  };
  return { pageCount: 1, page: async () => page, close: () => URL.revokeObjectURL(image.src) };
}
