import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ipc } from '../ipc.js';
import { openLecture, type DocPage, type LectureDoc } from '../lectureDoc.js';
import { reviewLocation } from '../reviewLocation.js';
import type { Box } from '../lectureText.js';
import type { CardWithState } from '../types.js';

type Panel = { id: string; canvas: HTMLCanvasElement; boxes: Box[]; width: number; height: number };

// Render away from the visible page until a matching answer can be covered.
export function DuePage({ card, revealed, reveal, fallback }: {
  card: CardWithState; revealed: boolean; reveal: () => void; fallback: () => void;
}) {
  const meta = card.meta!;
  const file = meta.lecture!;
  const [book, setBook] = useState<{file: string; doc: LectureDoc}>();
  const [panel, setPanel] = useState<Panel>();
  const [failed, setFailed] = useState('');
  const host = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(1);

  useEffect(() => {
    let live = true;
    let doc: LectureDoc | undefined;
    void ipc.readLecture(file).then(bytes => openLecture(file, bytes)).then(opened => {
      if (!live) return opened.close();
      doc = opened;
      setBook({file, doc});
    }).catch(() => { if (live) setFailed(file); });
    return () => { live = false; doc?.close(); };
  }, [file]);

  useEffect(() => {
    if (!book || book.file !== file) return;
    let live = true;
    setPanel(undefined);
    let task: ReturnType<DocPage['draw']> | undefined;
    void (async () => {
      const page = await book.doc.page(meta.page!);
      if (!live) return;
      const boxes = reviewLocation(meta, meta.io ? undefined : await page.text(() => {}));
      if (!live) return;
      if (!boxes.length || boxes.some(b => !(b.w > 0 && b.h > 0 && b.x >= 0 && b.y >= 0 &&
        b.x + b.w <= page.width + 1 && b.y + b.h <= page.height + 1))) throw Error('location');
      const canvas = document.createElement('canvas');
      task = page.draw(canvas, Math.min(3, 2200 / page.width, 4600 / page.height));
      await task.done;
      if (live) setPanel({id: card.id, canvas, boxes, width: page.width, height: page.height});
    })().catch(() => { if (live) setFailed(card.id); });
    return () => { live = false; task?.cancel(); };
  }, [book, file, card.id, meta]);

  const visible = panel?.id === card.id && panel;
  useLayoutEffect(() => {
    if (!visible || !body.current || !host.current) return;
    const parent = body.current;
    const scroller = host.current;
    parent.prepend(visible.canvas);
    const first = visible.boxes[0];
    const center = () => {
      scroller.scrollTop = parent.offsetTop + (first.y + first.h / 2) / visible.height * parent.clientHeight - scroller.clientHeight / 2;
      scroller.scrollLeft = (first.x + first.w / 2) / visible.width * parent.clientWidth - scroller.clientWidth / 2;
    };
    const observer = new ResizeObserver(center);
    observer.observe(parent);
    center();
    return () => { observer.disconnect(); visible.canvas.remove(); };
  }, [visible, zoom]);

  const unavailable = failed === file || failed === card.id;
  useEffect(() => { if (unavailable) fallback(); }, [unavailable, fallback]);
  return <div className="due-paper" ref={host}>
    {visible && !unavailable ? <div ref={body} className="due-sheet" style={{width: zoom * 100 + '%', aspectRatio: visible.width / visible.height}}>
      {visible.boxes.map((b, i) => <button type="button" key={i} onClick={reveal}
        className={'quiz-cover now ' + (revealed ? 'revealed' : 'hidden')} disabled={revealed}
        aria-label={revealed ? '已显示答案' : '揭开这处答案'} style={{
          left: b.x / visible.width * 100 + '%', top: b.y / visible.height * 100 + '%',
          width: b.w / visible.width * 100 + '%', height: b.h / visible.height * 100 + '%',
        }} />)}
    </div> : <p role="status">正在定位第 {meta.page} 页…</p>}
    {visible && <button type="button" className="due-zoom btn btn-sm" onClick={() => setZoom(zoom === 1 ? 1.6 : 1)}>{zoom === 1 ? '放大' : '适合宽度'}</button>}
  </div>;
}
