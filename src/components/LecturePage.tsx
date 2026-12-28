import { memo, useEffect, useRef, useState, type PointerEvent } from 'react';
import {
  findQuote,
  glyphAt,
  pictureBox,
  spanAt,
  spanBoxes,
  spanText,
  timesBefore,
  type Box,
  type PageText,
  type Span,
} from '../lectureText.js';
import { pageMaskBoxes } from '../pagePractice.js';
import { linesToLearn } from '../recite.js';
import type { DocPage, LectureDoc } from '../lectureDoc.js';
import type { CardWithState, Region } from '../types.js';
import type { DrillCover } from './Drill.js';

export interface PageMark {
  key: string;
  quote: string;
  blank?: string;
  nth?: number;
  region?: Region;
  card?: CardWithState;
}

export interface Picked {
  page: number;
  quote: string;
  blank?: string;
  nth?: number;
  context: string;
}

export interface PageOcclusion {
  activeKey: string | null;
  states: Record<string, 'hidden' | 'revealed' | 'known' | 'missed'>;
  onRevealKey: (key: string) => void;
}

interface LecturePageProps {
  doc: LectureDoc;
  number: number;
  width: number;
  ratio: number;
  marks: PageMark[];
  /** While the page is practised: what to hide. Nothing can be tapped then. */
  cover?: DrillCover;
  /** Local no-AI in-page occlusion self-test. */
  occlusion?: PageOcclusion;
  /** Highlighted mark jumped to from review or search. */
  focusedKey?: string | null;
  /** The mark whose two ends can be dragged. */
  activeKey: string | null;
  onTap: (picked: Picked) => void;
  onBlank: (picked: Picked) => void;
  onAdjust: (key: string, picked: Picked) => void;
  onPicture: (page: number, region: Region, image: Blob, text: PageText | null) => void;
}

type Drag =
  | { kind: 'text'; anchor: number; head: number; moved: boolean }
  | { kind: 'area'; x: number; y: number; to: [number, number] }
  | { kind: 'end'; key: string; span: Span; side: 'from' | 'to' };

const PICTURE_SCALE = 2.5;
const LETTER = /[\p{L}\p{N}]/u;

const areaOf = (d: { x: number; y: number; to: [number, number] }): Region => [
  Math.min(d.x, d.to[0]),
  Math.min(d.y, d.to[1]),
  Math.abs(d.to[0] - d.x),
  Math.abs(d.to[1] - d.y),
];

function trimSpan(text: PageText, { from, to }: Span): Span {
  while (from < to && !LETTER.test(text.glyphs[from].c)) from++;
  while (to > from && !LETTER.test(text.glyphs[to - 1].c)) to--;
  return { from, to };
}

const padded = (b: Box): Box => ({ x: b.x - b.h * 0.06, y: b.y - b.h * 0.12, w: b.w + b.h * 0.12, h: b.h * 1.24 });

export const LecturePage = memo(function LecturePage({
  doc,
  number,
  width,
  ratio,
  marks,
  cover,
  occlusion,
  focusedKey,
  activeKey,
  onTap,
  onBlank,
  onAdjust,
  onPicture,
}: LecturePageProps) {
  const box = useRef<HTMLDivElement | null>(null);
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const [near, setNear] = useState(false);
  const [page, setPage] = useState<DocPage | null>(null);
  const [text, setText] = useState<PageText | null>(null);
  const [reading, setReading] = useState<'busy' | 'failed' | null>(null);
  const [hover, setHover] = useState<Span | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);

  const scale = page ? width / page.width : 1;
  const height = page ? page.height * scale : width * ratio;

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const root = el.closest('.lecture-scroll');
    const loading = new IntersectionObserver(([e]) => setNear(e.isIntersecting), { root, rootMargin: '900px 0px' });
    loading.observe(el);
    return () => loading.disconnect();
  }, [number]);

  useEffect(() => {
    if (!near || page) return;
    let live = true;
    void doc.page(number).then((p) => live && setPage(p));
    return () => {
      live = false;
    };
  }, [near, page, doc, number]);

  useEffect(() => {
    if (!page) return;
    let live = true;
    void page
      .text(() => live && setReading('busy'))
      .then((found) => {
        if (!live) return;
        setText(found);
        setReading(null);
      })
      .catch(() => live && setReading('failed'));
    return () => {
      live = false;
    };
  }, [page]);

  useEffect(() => {
    const el = canvas.current;
    if (!near || !page || !el) return;
    const task = page.draw(el, scale * (window.devicePixelRatio || 1));
    task.done.catch(() => {});
    return () => {
      task.cancel();
      el.width = 0;
      el.height = 0;
    };
  }, [near, page, scale]);

  const now = cover?.spans.findIndex((s) => s.state === 'now');
  useEffect(() => {
    if (now === undefined || now < 0) return;
    const spot = box.current?.querySelector('.cover-line.now');
    const root = box.current?.closest('.lecture-scroll');
    if (!spot || !root) return;
    const [a, b] = [spot.getBoundingClientRect(), root.getBoundingClientRect()];
    if (a.top < b.top + 40 || a.bottom > b.bottom - 40) spot.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [now, text]);

  const quizNowKey = occlusion?.activeKey ?? null;
  useEffect(() => {
    const selector = quizNowKey ? '.quiz-cover.now' : focusedKey ? '.mark.focused' : null;
    if (!selector) return;
    const spot = box.current?.querySelector(selector);
    const root = box.current?.closest('.lecture-scroll');
    if (!spot || !root) return;
    const [a, b] = [spot.getBoundingClientRect(), root.getBoundingClientRect()];
    if (a.top < b.top + 40 || a.bottom > b.bottom - 40) spot.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [quizNowKey, focusedKey, text]);

  const pointOf = (e: PointerEvent): [number, number] => {
    const r = box.current!.getBoundingClientRect();
    return [(e.clientX - r.left) / scale, (e.clientY - r.top) / scale];
  };
  const picked = (span: Span, hidden?: Span): Picked => ({
    page: number,
    quote: spanText(text!.glyphs, span),
    ...(hidden && {
      blank: spanText(text!.glyphs, hidden),
      nth: timesBefore(spanText(text!.glyphs, { from: span.from, to: hidden.from }), spanText(text!.glyphs, hidden)),
    }),
    context: text!.spans.map((s) => spanText(text!.glyphs, s)).join('\n'),
  });

  const placed = text
    ? marks.flatMap((m) => {
        const quote = m.region ? null : findQuote(text.glyphs, m.quote);
        const blank = quote && m.blank ? findQuote(text.glyphs, m.blank, quote, m.nth) : null;
        return quote ? [{ ...m, span: blank ?? quote, sentence: quote }] : [];
      })
    : [];

  const down = (e: PointerEvent) => {
    if (e.button !== 0 || !page || cover || occlusion) return;
    const [x, y] = pointOf(e);
    const glyph = text ? glyphAt(text.glyphs, x, y) : null;
    if (glyph === null && e.pointerType !== 'mouse') return;
    e.currentTarget.setPointerCapture(e.pointerId);
    setHover(null);
    setDrag(
      glyph === null
        ? { kind: 'area', x, y, to: [x, y] }
        : { kind: 'text', anchor: glyph, head: glyph, moved: false }
    );
  };

  const move = (e: PointerEvent) => {
    if (cover || occlusion) return;
    const [x, y] = pointOf(e);
    if (!drag) {
      const glyph = text ? glyphAt(text.glyphs, x, y) : null;
      setHover(glyph === null ? null : spanAt(text!, glyph));
      return;
    }
    if (drag.kind === 'area') return setDrag({ ...drag, to: [x, y] });
    const glyph = glyphAt(text!.glyphs, x, y, 4);
    if (glyph === null) return;
    if (drag.kind === 'text') {
      if (glyph !== drag.head) setDrag({ ...drag, head: glyph, moved: true });
      return;
    }
    const span = { ...drag.span };
    if (drag.side === 'from') span.from = Math.min(glyph, span.to - 1);
    else span.to = Math.max(glyph + 1, span.from + 1);
    setDrag({ ...drag, span });
  };

  const up = () => {
    if (!drag) return;
    setDrag(null);
    if (drag.kind === 'area') {
      const region = areaOf(drag);
      if (region[2] > 24 && region[3] > 16) void cut(region);
      return;
    }
    if (drag.kind === 'end') {
      const mark = placed.find((m) => m.key === drag.key);
      if (!mark || (mark.span.from === drag.span.from && mark.span.to === drag.span.to)) return;
      const inside = drag.span.from >= mark.sentence.from && drag.span.to <= mark.sentence.to;
      if (mark.blank && inside) onAdjust(mark.key, picked(mark.sentence, drag.span));
      else onAdjust(mark.key, picked(drag.span));
      return;
    }
    if (!drag.moved) {
      const span = spanAt(text!, drag.anchor);
      if (!span) return;
      const b = pictureBox(text!, span);
      if (b) void cut([b.x, b.y, b.w, b.h]);
      else onTap(picked(span));
      return;
    }
    const chosen = trimSpan(text!, {
      from: Math.min(drag.anchor, drag.head),
      to: Math.max(drag.anchor, drag.head) + 1,
    });
    if (chosen.to <= chosen.from) return;
    const span = spanAt(text!, chosen.from);
    if (span && chosen.to <= span.to) {
      const whole = trimSpan(text!, span);
      if (whole.from === chosen.from && whole.to === chosen.to) onTap(picked(span));
      else onBlank(picked(span, chosen));
    } else onTap(picked(chosen));
  };

  const cut = async (region: Region) => {
    if (!page) return;
    const out = document.createElement('canvas');
    await page.draw(out, PICTURE_SCALE, region).done;
    out.toBlob((image) => image && onPicture(number, region, image, text), 'image/png');
  };

  const place = (b: Box) => ({
    left: b.x * scale,
    top: b.y * scale,
    width: b.w * scale,
    height: b.h * scale,
  });
  /** The title stays, the text below it is put away. */
  const sheetTop = (t: PageText) => {
    const tops = linesToLearn(t, page!.height).map((l) => t.glyphs[l.span.from]);
    return Math.min(...tops.map((g) => g.y - g.h * 0.4));
  };
  const boxesOf = (span: Span) => (text ? spanBoxes(text.glyphs, span) : []);

  const live: Span | null =
    drag?.kind === 'text' && drag.moved
      ? { from: Math.min(drag.anchor, drag.head), to: Math.max(drag.anchor, drag.head) + 1 }
      : drag?.kind === 'end'
        ? drag.span
        : null;
  const active = drag || occlusion ? undefined : placed.find((m) => m.key === activeKey);
  const ends = active ? boxesOf(active.span) : [];

  return (
    <div
      ref={box}
      className={`lecture-page${hover && !occlusion ? ' over-text' : ''}${cover || occlusion ? ' covered' : ''}`}
      style={{ width, height }}
      data-page={number}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={() => setDrag(null)}
      onPointerLeave={() => !drag && setHover(null)}
    >
      <canvas ref={canvas} />
      {reading && (
        <p className="lecture-note" role="status">
          {reading === 'busy' ? <span className="text-shimmer">正在认字…</span> : '这一页的字没认出来，可以拖个框剪图。'}
        </p>
      )}
      {text &&
        cover?.spans.flatMap(({ span, state }) =>
          boxesOf(span).map((b, i) => (
            <i key={`${span.from}-${i}`} className={`cover-line ${state}`} style={place(padded(b))} />
          ))
        )}
      {cover?.pictures.map(
        ({ box: b, state }) => state === 'hidden' && <i key={`${b.x}-${b.y}`} className="cover-line hidden" style={place(b)} />
      )}
      {text && cover && cover.questions.length > 0 && (
        <ol className="drill-sheet" style={{ top: sheetTop(text) * scale, fontSize: Math.min(20, Math.max(14, width * 0.021)) }}>
          {cover.questions.map((q) => (
            <li key={q.ask} className={q.state}>
              {q.ask}
              {(q.state === 'right' || q.state === 'wrong') && <small>{q.source}</small>}
            </li>
          ))}
        </ol>
      )}
      {!occlusion && hover && boxesOf(hover).map((b, i) => <i key={i} className="mark hover" style={place(b)} />)}
      {!occlusion &&
        placed
          .filter((m) => !(drag?.kind === 'end' && drag.key === m.key))
          .flatMap((m) =>
            boxesOf(m.span).map((b, i) => (
              <i
                key={`${m.key}-${i}`}
                className={`mark${m.blank ? ' blank' : ''}${focusedKey === m.key ? ' focused' : ''}`}
                style={place(b)}
              />
            ))
          )}
      {!occlusion &&
        marks.map(
          (m) =>
            m.region && (
              <i
                key={m.key}
                className={`mark area${focusedKey === m.key ? ' focused' : ''}`}
                style={place({ x: m.region[0], y: m.region[1], w: m.region[2], h: m.region[3] })}
              />
            )
        )}
      {occlusion &&
        placed
          .filter((m) => Boolean(occlusion.states[m.key]))
          .flatMap((m) => {
            const st = occlusion.states[m.key];
            const isNow = occlusion.activeKey === m.key;
            return boxesOf(m.span).map((b, i) => (
              <button
                key={`q-${m.key}-${i}`}
                type="button"
                className={`quiz-cover ${st}${isNow ? ' now' : ''}`}
                style={place(padded(b))}
                aria-label={st === 'hidden' ? '盖住的考点，点一下揭开' : '已揭开的考点'}
                onClick={(e) => {
                  e.stopPropagation();
                  occlusion.onRevealKey(m.key);
                }}
              />
            ));
          })}
      {occlusion &&
        marks
          .filter((m) => Boolean(m.region && occlusion.states[m.key]))
          .flatMap((m) => {
            const st = occlusion.states[m.key];
            const covers = pageMaskBoxes(m.region!, m.card?.meta?.io);
            return covers.map((box) => (
              <button
                key={`qr-${m.key}-${box.id}`}
                type="button"
                className={`quiz-cover ${st}${occlusion.activeKey === m.key ? ' now' : ''}`}
                style={place(box)}
                aria-label={st === 'hidden' ? '盖住的图片考点，点一下揭开' : '已揭开的图片考点'}
                onClick={(e) => {
                  e.stopPropagation();
                  occlusion.onRevealKey(m.key);
                }}
              />
            ));
          })}
      {live && boxesOf(live).map((b, i) => <i key={i} className="mark" style={place(b)} />)}
      {drag?.kind === 'area' && (
        <i
          className="mark area"
          style={place({ x: areaOf(drag)[0], y: areaOf(drag)[1], w: areaOf(drag)[2], h: areaOf(drag)[3] })}
        />
      )}
      {active &&
        ends.length > 0 &&
        (['from', 'to'] as const).map((side) => {
          const b = side === 'from' ? ends[0] : ends[ends.length - 1];
          return (
            <span
              key={side}
              className={`mark-end ${side}`}
              style={{ left: (side === 'from' ? b.x : b.x + b.w) * scale, top: b.y * scale, height: b.h * scale }}
              onPointerDown={(e) => {
                e.stopPropagation();
                box.current!.setPointerCapture(e.pointerId);
                setDrag({ kind: 'end', key: active.key, span: active.span, side });
              }}
            />
          );
        })}
      {!cover && !occlusion && text?.spans.map((s) => (
        <button
          key={s.from}
          type="button"
          className="lecture-key"
          style={place(spanBoxes(text.glyphs, s)[0])}
          aria-label={spanText(text.glyphs, s)}
          onFocus={() => setHover(s)}
          onBlur={() => setHover(null)}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' && e.key !== ' ') return;
            e.preventDefault();
            onTap(picked(s));
          }}
        />
      ))}
    </div>
  );
});
