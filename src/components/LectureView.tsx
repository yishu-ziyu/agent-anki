import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { FileUp, X } from '../icons.js';
import { ipc } from '../ipc.js';
import { spanText, timesBefore, type PageText } from '../lectureText.js';
import { lookingAt } from '../ocr.js';
import { linesToRecite, type Line } from '../recite.js';
import { openLecture, type LectureDoc } from '../lectureDoc.js';
import type { CardWithState, Lecture, LectureMark, Region, StoredMediaRef } from '../types.js';
import { LecturePage, type PageMark, type Picked } from './LecturePage.js';
import { Recital, type CoverLine, type RecitalPage, type RecitalResult } from './Recital.js';
import { normalizeMediaUrl } from './MarkdownText.js';

interface LectureViewProps {
  hasKimiKey: boolean;
  onReview: (deckId: string) => void;
  onDataChanged: () => Promise<void>;
  onToast: (msg: string, isErr?: boolean) => void;
}

interface Item extends PageMark {
  page: number;
  context: string;
  /** asking: AI is writing the question. choose: the learner picks what to hide. */
  state: 'asking' | 'choose' | 'done';
  card?: CardWithState;
  image?: StoredMediaRef;
  text?: PageText | null;
}

const LAST = 'aa:lecture';
const pageKey = (file: string) => `aa:lecture-page:${file}`;
const PAGE_MAX = 860;
/** A page forgotten whole must not turn into a pile: this many cards at a time. */
const CARDS_AT_ONCE = 5;
const QUESTIONS_AT_ONCE = 3;

interface Recited extends RecitalResult {
  page: number;
  context: string;
  total: number;
  /** Missed lines that had a card already. */
  had: number;
  made: number;
  left: Line[];
}

const toItem = (card: CardWithState): Item => ({
  key: card.id,
  page: card.meta?.page ?? 1,
  quote: card.meta?.quote ?? '',
  blank: card.meta?.blank,
  nth: card.meta?.nth,
  region: card.meta?.region,
  context: '',
  state: 'done',
  card,
});

const words = (() => {
  const cutter = new Intl.Segmenter('zh', { granularity: 'word' });
  return (s: string) => Array.from(cutter.segment(s), (w) => ({ text: w.segment, at: w.index, solid: !!w.isWordLike }));
})();

export function LectureView({ hasKimiKey, onReview, onDataChanged, onToast }: LectureViewProps) {
  const [lectures, setLectures] = useState<Lecture[] | null>(null);
  const [file, setFile] = useState<string | null>(null);
  const [doc, setDoc] = useState<LectureDoc | null>(null);
  const [ratio, setRatio] = useState(1.4);
  const [items, setItems] = useState<Item[]>([]);
  const [active, setActive] = useState<string | null>(null);
  const [flipped, setFlipped] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [width, setWidth] = useState(0);
  const [recital, setRecital] = useState<RecitalPage | null>(null);
  const [covered, setCovered] = useState<CoverLine[]>([]);
  const [recited, setRecited] = useState<Recited | null>(null);
  const scroller = useRef<HTMLDivElement | null>(null);
  const itemsNow = useRef<Item[]>([]);
  itemsNow.current = items;

  const lecture = lectures?.find((l) => l.file === file) ?? null;

  const open = useCallback((l: Lecture) => {
    localStorage.setItem(LAST, l.file);
    setFile(l.file);
  }, []);

  useEffect(() => {
    void ipc
      .listLectures()
      .then((all) => {
        setLectures(all);
        const last = all.find((l) => l.file === localStorage.getItem(LAST)) ?? all[0];
        if (last) setFile(last.file);
      })
      .catch((err) => {
        setLectures([]);
        onToast(String(err), true);
      });
  }, [onToast]);

  const bringIn = useCallback(
    async (get: () => Promise<Lecture | null>) => {
      try {
        const added = await get();
        if (!added) return;
        setLectures(await ipc.listLectures());
        open(added);
      } catch (err) {
        onToast(String(err), true);
      }
    },
    [onToast, open]
  );

  useEffect(() => {
    const stop = getCurrentWebview().onDragDropEvent(({ payload }) => {
      if (payload.type === 'drop' && payload.paths[0]) void bringIn(() => ipc.importLecture(payload.paths[0]));
    });
    return () => void stop.then((off) => off());
  }, [bringIn]);

  useEffect(() => {
    if (!lecture) return;
    let live = true;
    let opened: LectureDoc | null = null;
    setDoc(null);
    setItems([]);
    setActive(null);
    setRecital(null);
    setRecited(null);
    void (async () => {
      try {
        const [bytes, cards] = await Promise.all([ipc.readLecture(lecture.file), ipc.getCards(lecture.title, 'all')]);
        if (!live) return;
        opened = await openLecture(lecture.file, bytes);
        const first = await opened.page(1);
        if (!live) return opened.close();
        setRatio(first.height / first.width);
        setItems(cards.filter((c) => c.meta?.lecture === lecture.file).map(toItem).reverse());
        setDoc(opened);
      } catch (err) {
        if (live) onToast(`打不开这份讲义：${String(err)}`, true);
      }
    })();
    return () => {
      live = false;
      opened?.close();
    };
  }, [lecture?.file, onToast]);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const watch = new ResizeObserver(([e]) => setWidth(Math.min(PAGE_MAX, Math.floor(e.contentRect.width))));
    watch.observe(el);
    return () => watch.disconnect();
  }, [doc]);

  const goTo = useCallback((n: number, behavior: ScrollBehavior = 'smooth') => {
    scroller.current?.querySelector(`[data-page="${n}"]`)?.scrollIntoView({ block: 'start', behavior });
  }, []);

  const placed = useRef<string | null>(null);
  useEffect(() => {
    if (!doc || !width || !file || placed.current === file) return;
    placed.current = file;
    const last = Number(localStorage.getItem(pageKey(file)));
    if (last > 1) goTo(last, 'instant');
  }, [doc, width, file, goTo]);

  const seen = useCallback(
    (n: number) => {
      setPage(n);
      lookingAt(n);
      if (file && placed.current === file) localStorage.setItem(pageKey(file), String(n));
    },
    [file]
  );

  const patch = (key: string, next: Partial<Item>) =>
    setItems((all) => all.map((i) => (i.key === key ? { ...i, ...next } : i)));

  const markOf = (i: Pick<Item, 'page' | 'quote' | 'blank' | 'nth' | 'region'>): LectureMark => ({
    lecture: file!,
    page: i.page,
    quote: i.quote,
    blank: i.blank,
    nth: i.nth,
    region: i.region,
  });

  const settle = async (key: string, card: CardWithState, extra: Partial<Item> = {}) => {
    if (!itemsNow.current.some((i) => i.key === key)) {
      await ipc.deleteCard(card.id);
      return;
    }
    patch(key, { ...extra, state: 'done', card });
    await onDataChanged();
  };

  const ask = async (item: Item) => {
    if (!hasKimiKey) return;
    try {
      const draft = await ipc.draftLectureQuestion(item.quote, item.context);
      if (!itemsNow.current.some((i) => i.key === item.key)) return;
      await settle(item.key, await ipc.addLectureCard(markOf(item), draft));
    } catch (err) {
      patch(item.key, { state: 'choose' });
      onToast(`${String(err)} 先自己点一个词挖空。`, true);
    }
  };

  const hide = async (item: Item, blank: string, nth = 0) => {
    try {
      const card = await ipc.addLectureCard(markOf({ ...item, blank, nth }));
      await settle(item.key, card, { blank, nth });
    } catch (err) {
      onToast(String(err), true);
    }
  };

  const add = (from: Picked, state: Item['state']) => {
    const item: Item = { ...from, key: crypto.randomUUID(), state };
    itemsNow.current = [item, ...itemsNow.current];
    setItems((all) => [item, ...all]);
    setActive(item.key);
    setFlipped(null);
    return item;
  };

  const drop = async (item: Item) => {
    itemsNow.current = itemsNow.current.filter((i) => i.key !== item.key);
    setItems((all) => all.filter((i) => i.key !== item.key));
    if (!item.card) return;
    try {
      await ipc.deleteCard(item.card.id);
      await onDataChanged();
    } catch (err) {
      onToast(String(err), true);
    }
  };

  const tap = (from: Picked) => {
    const same = itemsNow.current.find((i) => i.page === from.page && i.quote === from.quote && !i.blank);
    if (!same) {
      const item = add(from, hasKimiKey ? 'asking' : 'choose');
      void ask(item);
    } else if (same.card?.fsrs.reps) setActive(same.key);
    else void drop(same);
  };

  const blankOut = (from: Picked) => {
    const same = itemsNow.current.some((i) => i.page === from.page && i.quote === from.quote && i.blank === from.blank && (i.nth ?? 0) === (from.nth ?? 0));
    if (!same) void hide(add(from, 'asking'), from.blank!, from.nth);
  };

  const adjust = (key: string, to: Picked) => {
    const old = itemsNow.current.find((i) => i.key === key);
    if (!old) return;
    void drop(old);
    if (to.blank) blankOut(to);
    else tap(to);
  };

  const picture = async (n: number, region: Region, image: Blob, text: PageText | null) => {
    const item = add({ page: n, quote: '', context: '' }, 'asking');
    patch(item.key, { region, text });
    try {
      patch(item.key, { image: await ipc.storeImageBytes(image), state: 'choose' });
    } catch (err) {
      void drop(item);
      onToast(String(err), true);
    }
  };

  const cover = async (item: Item, rect: Region) => {
    const { image, region, text } = item;
    if (!image || !region) return;
    const perPoint = image.width / region[2];
    const label = (text?.glyphs ?? [])
      .filter((g) => {
        const x = (g.x + g.w / 2 - region[0]) * perPoint;
        const y = (g.y + g.h / 2 - region[1]) * perPoint;
        return x > rect[0] && x < rect[0] + rect[2] && y > rect[1] && y < rect[1] + rect[3];
      })
      .map((g) => g.c)
      .join('')
      .trim();
    try {
      const [card] = await ipc.addLecturePicture(markOf(item), image.fileName, [image.width, image.height], [
        { id: 'r1', rect: rect.map(Math.round) as Region, label: label || '图上盖住的地方' },
      ]);
      await settle(item.key, card);
    } catch (err) {
      onToast(String(err), true);
    }
  };

  const startRecital = async () => {
    try {
      const from = await doc!.page(page);
      const text = await from.text();
      const lines = linesToRecite(text, from.height);
      if (!lines.length) return onToast('这一页没有整句的话可以背。', true);
      setActive(null);
      setRecited(null);
      setCovered(lines.map((l) => ({ ...l, said: false, shown: 0 })));
      setRecital({ page, text, lines });
      goTo(page, 'instant');
    } catch (err) {
      onToast(String(err), true);
    }
  };

  /** Turn the next few missed lines into cards, first line of the page on top. */
  const makeCards = async (from: Recited) => {
    const now = from.left.slice(0, CARDS_AT_ONCE);
    setRecited({ ...from, made: from.made + now.length, left: from.left.slice(now.length) });
    const waiting = now
      .slice()
      .reverse()
      .map((l) => add({ page: from.page, quote: l.text, context: from.context }, hasKimiKey ? 'asking' : 'choose'))
      .reverse();
    setActive(null);
    await Promise.all(
      Array.from({ length: QUESTIONS_AT_ONCE }, async () => {
        for (let item = waiting.shift(); item; item = waiting.shift()) await ask(item);
      })
    );
  };

  const finishRecital = (result: RecitalResult) => {
    const { page: n, text, lines } = recital!;
    setRecital(null);
    const left = result.missed.filter((l) => !itemsNow.current.some((i) => i.page === n && i.quote === l.text));
    void makeCards({
      ...result,
      page: n,
      context: text.spans.map((s) => spanText(text.glyphs, s)).join('\n'),
      total: lines.length,
      had: result.missed.length - left.length,
      made: 0,
      left,
    });
  };

  const handlers = useRef({ tap, blankOut, adjust, picture });
  handlers.current = { tap, blankOut, adjust, picture };
  const onTap = useCallback((p: Picked) => handlers.current.tap(p), []);
  const onBlank = useCallback((p: Picked) => handlers.current.blankOut(p), []);
  const onAdjust = useCallback((k: string, p: Picked) => handlers.current.adjust(k, p), []);
  const onPicture = useCallback(
    (n: number, r: Region, b: Blob, t: PageText | null) => void handlers.current.picture(n, r, b, t),
    []
  );

  const byPage = useMemo(() => {
    const map = new Map<number, Item[]>();
    for (const i of items) map.set(i.page, [...(map.get(i.page) ?? []), i]);
    return map;
  }, [items]);

  const missedTexts = useMemo(() => recited?.left.map((l) => l.text), [recited]);
  const due = items.filter((i) => i.card?.isDue).length;
  const pick = () => void bringIn(ipc.pickLecture);

  if (lectures && !lectures.length)
    return (
      <div className="lecture-empty">
        <button type="button" className="drop-box" onClick={pick}>
          打开一份讲义，或者直接拖进来
        </button>
      </div>
    );

  return (
    <div className="lecture">
      <div className="lecture-bar" data-tauri-drag-region>
        <select
          className="lecture-name"
          aria-label="换一份讲义"
          value={file ?? ''}
          disabled={!!recital}
          onChange={(e) => open(lectures!.find((l) => l.file === e.target.value)!)}
        >
          {lectures?.map((l) => (
            <option key={l.file} value={l.file}>{l.title}</option>
          ))}
        </select>
        {doc && (
          <button
            type="button"
            className="recite-btn"
            onClick={() => (recital ? setRecital(null) : void startRecital())}
          >
            {recital ? '不背了' : '合上背'}
          </button>
        )}
        {doc && !recital && (
          <label className="lecture-count">
            <input
              key={page}
              aria-label="跳到第几页"
              inputMode="numeric"
              defaultValue={page}
              onFocus={(e) => e.target.select()}
              onKeyDown={(e) => {
                if (e.key !== 'Enter') return;
                const n = Math.round(Number(e.currentTarget.value));
                if (n >= 1 && n <= doc.pageCount) goTo(n, 'instant');
                e.currentTarget.blur();
              }}
            />
            / {doc.pageCount}
          </label>
        )}
        <button type="button" className="icon-btn" title="打开另一份讲义" aria-label="打开另一份讲义" onClick={pick}>
          <FileUp size={16} />
        </button>
      </div>

      <div className={`lecture-scroll${recital ? ' reciting' : ''}`} ref={scroller}>
        {!doc && <p className="lecture-wait"><span className="text-shimmer">正在打开讲义…</span></p>}
        {doc && width > 0 &&
          Array.from({ length: doc.pageCount }, (_, i) => (
            <LecturePage
              key={`${file}-${i + 1}`}
              doc={doc}
              number={i + 1}
              width={width}
              ratio={ratio}
              marks={recital?.page === i + 1 ? NONE : (byPage.get(i + 1) ?? NONE)}
              cover={recital?.page === i + 1 ? covered : undefined}
              missed={recited?.page === i + 1 ? missedTexts : undefined}
              activeKey={active}
              onTap={onTap}
              onBlank={onBlank}
              onAdjust={onAdjust}
              onPicture={onPicture}
              onVisible={seen}
            />
          ))}
      </div>

      <section className="tray" aria-label="做好的卡" aria-live="polite">
        {recital ? (
          <Recital
            key={recital.page}
            recital={recital}
            hasKimiKey={hasKimiKey}
            onCover={setCovered}
            onDone={finishRecital}
            onToast={onToast}
          />
        ) : (
        <>
        {items.length === 0 && doc && !recited && (
          <p className="tray-empty">点一句，这里就多一张卡。<br />划几个字，就把那几个字挖空。<br />在图上拖个框，就把图剪下来。</p>
        )}
        {due > 0 && (
          <button type="button" className="squish-btn tray-start" onClick={() => onReview(lecture!.title)}>
            复习这 {due} 张
          </button>
        )}
        {recited && (
          <div className="recited">
            <p>{summary(recited)}</p>
            {recited.left.length > 0 && (
              <button type="button" onClick={() => void makeCards(recited)}>
                再做 {Math.min(CARDS_AT_ONCE, recited.left.length)} 张
              </button>
            )}
          </div>
        )}
        <div className="tray-list">
          {items.map((i) => (
            <TrayCard
              key={i.key}
              item={i}
              back={flipped === i.key}
              onFlip={() => {
                setFlipped((f) => (f === i.key ? null : i.key));
                setActive(i.key);
                if (i.page !== page) goTo(i.page);
              }}
              onHide={(word, at) => void hide(i, word, timesBefore(i.quote, word, at))}
              onCover={(rect) => void cover(i, rect)}
              onDrop={() => void drop(i)}
            />
          ))}
        </div>
        </>
        )}
      </section>
    </div>
  );
}

const NONE: Item[] = [];

function summary({ page, total, missed, wrong, helped, had, made, left }: Recited) {
  if (!missed.length) return `第 ${page} 页 ${total} 句，都背出来了。`;
  const why = [wrong && `${wrong} 句说反或说错了`, helped && `${helped} 句看了字才想起来`].filter(Boolean).join('，');
  return [
    `第 ${page} 页 ${total} 句，漏了 ${missed.length} 句${why && `，其中 ${why}`}。`,
    had && `${had} 句本来就有卡。`,
    made && (left.length ? `先做 ${made} 张，剩下的在讲义上标了黄。` : `做成 ${made} 张卡。`),
  ]
    .filter(Boolean)
    .join('');
}

interface TrayCardProps {
  item: Item;
  back: boolean;
  onFlip: () => void;
  onHide: (word: string, at: number) => void;
  onCover: (rect: Region) => void;
  onDrop: () => void;
}

function TrayCard({ item, back, onFlip, onHide, onCover, onDrop }: TrayCardProps) {
  const { card, state, image } = item;
  const io = card?.meta?.io;
  let body;
  if (state === 'asking') body = <div className="mini-face"><small>{item.quote}</small><span className="text-shimmer">正在出题…</span></div>;
  else if (image && state === 'choose') body = <PictureCover image={image} onCover={onCover} />;
  else if (state === 'choose')
    body = (
      <div className="mini-face">
        <small>点要背的词</small>
        <span className="mini-words">
          {words(item.quote).map((w) =>
            w.solid ? <button key={w.at} type="button" onClick={() => onHide(w.text, w.at)}>{w.text}</button> : <span key={w.at}>{w.text}</span>
          )}
        </span>
      </div>
    );
  else
    body = (
      <button type="button" className={`mini-face${back ? ' back' : ''}`} onClick={onFlip}>
        <small>{back ? '答案' : '先想一下，再点开'}</small>
        {io ? (
          <span className="mini-picture">
            <img src={normalizeMediaUrl(io.image)} alt="" />
            {!back &&
              io.masks.map((m) => (
                <i
                  key={m.id}
                  style={{
                    left: `${(m.rect[0] / io.size[0]) * 100}%`,
                    top: `${(m.rect[1] / io.size[1]) * 100}%`,
                    width: `${(m.rect[2] / io.size[0]) * 100}%`,
                    height: `${(m.rect[3] / io.size[1]) * 100}%`,
                  }}
                />
              ))}
          </span>
        ) : back ? (
          (item.blank ?? card?.answer)
        ) : (
          card?.question
        )}
      </button>
    );
  return (
    <div className="mini">
      {body}
      <button type="button" className="icon-btn mini-x" aria-label="不要这张" onClick={onDrop}>
        <X size={14} />
      </button>
    </div>
  );
}

function PictureCover({ image, onCover }: { image: StoredMediaRef; onCover: (rect: Region) => void }) {
  const [from, setFrom] = useState<[number, number] | null>(null);
  const [to, setTo] = useState<[number, number]>([0, 0]);
  const at = (e: PointerEvent): [number, number] => {
    const r = e.currentTarget.getBoundingClientRect();
    const clamp = (v: number) => Math.max(0, Math.min(1, v));
    return [clamp((e.clientX - r.left) / r.width), clamp((e.clientY - r.top) / r.height)];
  };
  const rect = from && [Math.min(from[0], to[0]), Math.min(from[1], to[1]), Math.abs(to[0] - from[0]), Math.abs(to[1] - from[1])];
  return (
    <div className="mini-face">
      <small>拖一下，盖住要背的地方</small>
      <span
        className="mini-picture cover"
        onPointerDown={(e) => {
          e.preventDefault();
          e.currentTarget.setPointerCapture(e.pointerId);
          setFrom(at(e));
          setTo(at(e));
        }}
        onPointerMove={(e) => from && setTo(at(e))}
        onPointerUp={() => {
          setFrom(null);
          if (rect && rect[2] > 0.03 && rect[3] > 0.03)
            onCover([rect[0] * image.width, rect[1] * image.height, rect[2] * image.width, rect[3] * image.height]);
        }}
      >
        <img src={normalizeMediaUrl(image.fileName)} alt="从讲义上剪下来的图" draggable={false} />
        {rect && <i style={{ left: `${rect[0] * 100}%`, top: `${rect[1] * 100}%`, width: `${rect[2] * 100}%`, height: `${rect[3] * 100}%` }} />}
      </span>
    </div>
  );
}
