import { invoke } from '@tauri-apps/api/core';
import { strToU8, zipSync } from 'fflate';
import type { CardWithState, ImageOcclusionMeta } from './types.js';

const html = (s: string) => s.replace(/[\u0000-\u001f]/g, c => c === '\n' ? '\n' : ' ')
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('\n', '<br>')
  .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');

async function imagePair(io: ImageOcclusionMeta) {
  const bytes = await invoke<ArrayBuffer>('lecture_image', { name: io.image });
  const url = URL.createObjectURL(new Blob([bytes], {type:'image/png'}));
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx || !io.masks.length || io.size.some(n => n <= 0)) throw Error('无法生成图片遮挡');
    ctx.drawImage(img, 0, 0);
    ctx.fillStyle = '#123326';
    for (const {rect:[x,y,w,h]} of io.masks) {
      const sx = canvas.width / io.size[0], sy = canvas.height / io.size[1];
      ctx.fillRect(Math.floor(x*sx), Math.floor(y*sy), Math.ceil(w*sx)+1, Math.ceil(h*sy)+1);
    }
    const masked = await new Promise<Blob>((resolve,reject) =>
      canvas.toBlob(b => b ? resolve(b) : reject(Error('图片转换失败')), 'image/png'));
    return [new Uint8Array(await masked.arrayBuffer()), new Uint8Array(bytes)];
  } finally { URL.revokeObjectURL(url); }
}

export async function makePackage(deck: string, cards: CardWithState[]) {
  const files: Record<string, Uint8Array> = {};
  const media: Record<string,string> = {};
  const notes = [];
  let count = 0;
  for (const card of cards) {
    let front = html(card.question), back = html(card.answer);
    const io = card.meta?.io;
    if (io) {
      const tags: string[] = [];
      for (const data of await imagePair(io)) {
        const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', data.slice().buffer));
        const filename = 'aa_' + Array.from(hash, n => n.toString(16).padStart(2,'0')).join('') + '.png';
        files[count] = data;
        media[count++] = filename;
        tags.push('<img src="' + filename + '">');
      }
      const withImage = (text: string, tag: string) => {
        const caption = text.replaceAll(`![图像遮挡卡](anki-media://localhost/${io.image})`, '').trim();
        return caption ? html(caption) + '<br>' + tag : tag;
      };
      front = withImage(card.question, tags[0]);
      back = withImage(card.answer, tags[1]);
    }
    notes.push({id: card.id, front, back, source: html(card.source || '')});
  }
  files['collection.anki2'] = new Uint8Array(await invoke<ArrayBuffer>('anki_collection', {deck,notes}));
  files.media = strToU8(JSON.stringify(media));
  return zipSync(files, {level: 0});
}
