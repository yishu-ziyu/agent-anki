import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { confirm } from '@tauri-apps/plugin-dialog';
import { PagePractice } from './PagePractice.js';
import { FileUp, X } from '../icons.js';
import { picturesUnder } from '../ink.js';
import { ipc } from '../ipc.js';
import { spanText, timesBefore, type Box, type PageText } from '../lectureText.js';
import { lookingAt } from '../ocr.js';
import { cardOf, PASS, stepsFor, UNFIT, WEIGHTS, type Step } from '../drill.js';
import { linesToLearn, type Line } from '../recite.js';
import { inTable, tableOn } from '../table.js';
import { openLecture, type LectureDoc } from '../lectureDoc.js';
import type { CardWithState, DrillPlan, Lecture, LectureMark, Region, StoredMediaRef } from '../types.js';
import { LecturePage, type PageMark, type Picked } from './LecturePage.js';
import { Drill, WeightPicker, type DrillCover } from './Drill.js';
import { normalizeMediaUrl } from './MarkdownText.js';

interface LectureViewProps {
  hasKimiKey: boolean;
  onReview: (deckId: string, file: string) => void;
  onDataChanged: () => Promise<unknown>;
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

interface Practice {
  page: number;
  text: PageText;
  lines: Line[];
  pictures: (Box | null)[];
  plan: DrillPlan;
  weight: number;
  steps: Step[];
}

interface Tally {
  asked: number;
  right: number;
  /** Missed ones that had a card already. */
  had: number;
  made: number;
}

/** What came of the last round. */
interface Round extends Tally {
  practice: Practice;
}

const weightKey = (file: string, page: number) => `aa:drill:${file}:${page}`;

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
  const [selfTest, setSelfTest] = useState<{page: number; cards: CardWithState[]} | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [doc, setDoc] = useState<LectureDoc | null>(null);
  const [ratio, setRatio] = useState(1.4);
  const [items, setItems] = useState<Item[]>([]);
  const [active, setActive] = useState<string | null>(null);
  const [flipped, setFlipped] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [width, setWidth] = useState(0);
  const [practice, setPractice] = useState<Practice | null>(null);
  const [planning, setPlanning] = useState(false);
  const [covered, setCovered] = useState<DrillCover>(NO_COVER);
  /** The page that was asked for and cannot be practised. */
  const [unfit, setUnfit] = useState<{ page: number; kind: string } | null>(null);
  const [round, setRound] = useState<Round | null>(null);
  const tally = useRef<Tally>({ asked: 0, right: 0, had: 0, made: 0 });
  const scroller = useRef<HTMLDivElement | null>(null);
  const itemsNow = useRef<Item[]>([]);
  itemsNow.current = items;
  const fileNow = useRef(file);
  fileNow.current = file;

  const lecture = lectures?.find((l) => l.file === file) ?? null;

  const open = useCallback((l: Lecture) => {
    localStorage.setItem(LAST, l.file);
    if (l.file === fileNow.current) {
      setAttempt((n) => n + 1);
      return;
    }
    setDoc(null);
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
    placed.current = null;
    setPage(1);
    setFailed(false);
    setUnfit(null);
    setSelfTest(null);
    setItems([]);
    setActive(null);
    setPractice(null);
    setRound(null);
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
        if (live) setFailed(true);
      }
    })();
    return () => {
      live = false;
      opened?.close();
    };
  }, [lecture?.file, attempt]);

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
    const el = scroller.current;
    if (!el || !doc || !width || !file) return;
    const last = Number(localStorage.getItem(pageKey(file)));
    const initial = last > 1 && last <= doc.pageCount ? last : 1;
    placed.current = file;
    goTo(initial, 'instant');
    let current = 0;
    // Read the page at the top of the viewport, independent of observer callback order.
    const track = () => {
      if (placed.current !== file || fileNow.current !== file) return;
      const edge = el.getBoundingClientRect().top + Math.min(60, el.clientHeight * 0.15);
      let low = 0, high = el.children.length - 1;
      while (low < high) {
        const mid = (low + high) >> 1;
        if (el.children[mid].getBoundingClientRect().bottom < edge) low = mid + 1;
        else high = mid;
      }
      const n = Number(el.children[low]?.getAttribute('data-page'));
      if (!n || current === n) return;
      current = n;
      setPage(n);
      lookingAt(n);
      localStorage.setItem(pageKey(file), String(n));
    };
    track();
    el.addEventListener('scroll', track);
    return () => el.removeEventListener('scroll', track);
  }, [doc, width, file, goTo]);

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
    if (fileNow.current !== file) {
      await onDataChanged();
      return;
    }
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

  const saving = useRef(new Set<string>());
  const hide = async (item: Item, blank: string, nth = 0) => {
    if (saving.current.has(item.key)) return;
    if (itemsNow.current.some((i) => i.key !== item.key && i.page === item.page && i.quote === item.quote && i.blank === blank && (i.nth ?? 0) === nth)) {
      void drop(item);
      return onToast('这处已经做成卡了。');
    }
    saving.current.add(item.key);
    patch(item.key, { state: 'asking', blank, nth });
    try {
      const card = await ipc.addLectureCard(markOf({ ...item, blank, nth }));
      await settle(item.key, card, { blank, nth });
    } catch (err) {
      patch(item.key, { state: 'choose', blank: undefined });
      onToast(String(err), true);
    } finally {
      saving.current.delete(item.key);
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
    } else if (same.card) setActive(same.key);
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

  /** Start a round. A weight the page has nothing for is skipped. */
  const begin = (on: Omit<Practice, 'weight' | 'steps'>, wanted: number) => {
    const weight = [wanted, 0, 1, 2].find((w) => stepsFor(on.plan, on, w).length);
    if (weight === undefined) return setUnfit({ page: on.page, kind: on.plan.kind });
    if (weight !== wanted) onToast(`这一页没有能考「${WEIGHTS[wanted].name}」的句子。`);
    localStorage.setItem(weightKey(file!, on.page), String(weight));
    setActive(null);
    setRound(null);
    // What was covered on the page practised before does not fit this one.
    setCovered(NO_COVER);
    tally.current = { asked: 0, right: 0, had: 0, made: 0 };
    setPractice({ ...on, weight, steps: stepsFor(on.plan, on, weight) });
    goTo(on.page, 'instant');
  };

  const startPractice = async () => {
    if (!hasKimiKey) return;
    const [from, n] = [file!, page];
    setPlanning(true);
    setUnfit(null);
    try {
      const shown = await doc!.page(n);
      const text = await shown.text();
      const tables = tableOn(text);
      const lines = linesToLearn(text, shown.height).filter((l) => !inTable(tables, text, l.span));
      if (!lines.length) return setUnfit({ page: n, kind: tables.length ? '表格' : '讲解' });
      const others = text.spans.filter((s) => !lines.some((l) => l.span === s)).map((s) => spanText(text.glyphs, s));
      const [plan, pictures] = await Promise.all([
        ipc.planDrill(from, n, lines.map((l) => l.text), others),
        picturesUnder(shown, text, lines),
      ]);
      if (fileNow.current !== from) return;
      begin({ page: n, text, lines, pictures, plan }, Number(localStorage.getItem(weightKey(from, n)) ?? 0));
    } catch (err) {
      onToast(String(err), true);
    } finally {
      setPlanning(false);
    }
  };

  /** A missed one becomes a card at once, so that leaving halfway loses nothing. */
  const answered = async (step: Step, right: boolean) => {
    const { page: n, text } = practice!;
    const count = tally.current;
    count.asked += 1;
    if (right) return void (count.right += 1);
    const { draft, ...mark } = cardOf(step, text);
    const had = itemsNow.current.some(
      (i) => i.page === n && i.quote === mark.quote && i.blank === mark.blank && (!draft || i.card?.question === draft.question)
    );
    if (had) return void (count.had += 1);
    const item = add({ page: n, ...mark, context: '' }, 'asking');
    setActive(null);
    count.made += 1;
    try {
      await settle(item.key, await ipc.addLectureCard(markOf(item), draft));
    } catch (err) {
      count.made -= 1;
      void drop(item);
      onToast(String(err), true);
    }
  };

  const finish = () => {
    const done = practice!;
    const { asked, right } = tally.current;
    if (asked === done.steps.length && right / asked >= PASS)
      localStorage.setItem(weightKey(file!, done.page), String(Math.min(done.weight + 1, WEIGHTS.length - 1)));
    setPractice(null);
    if (asked) setRound({ practice: done, ...tally.current });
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

  const pageCards = (byPage.get(page) ?? []).flatMap((i) => i.card ? [i.card] : []);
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
          disabled={!!practice}
          onChange={(e) => open(lectures!.find((l) => l.file === e.target.value)!)}
        >
          {lectures?.map((l) => (
            <option key={l.file} value={l.file}>{l.title}</option>
          ))}
        </select>
        {doc && !practice && pageCards.length > 0 && (
          <button type="button" className="recite-btn" onClick={() => setSelfTest({ page, cards: pageCards })}>
            自测本页 {pageCards.length} 张
          </button>
        )}
        {doc && hasKimiKey && (
          <button
            type="button"
            className="recite-btn"
            title="盖住这一页的一部分，一处一处考你"
            disabled={planning}
            onClick={() => (practice ? finish() : void startPractice())}
          >
            {practice ? '不练了' : planning ? '正在挑考什么…' : '考我这页'}
          </button>
        )}
        {doc && !practice && (
          <label className="lecture-count">
            <input
              key={page}
              aria-label="跳到第几页"
              inputMode="numeric"
              defaultValue={page}
              onBlur={(e) => { e.currentTarget.value = String(page); }}
              onFocus={(e) => e.target.select()}
              onKeyDown={(e) => {
                if (e.key !== 'Enter') return;
                const n = Math.round(Number(e.currentTarget.value));
                if (n >= 1 && n <= doc.pageCount) goTo(n, 'instant');
                else onToast(`请输入 1 到 ${doc.pageCount} 之间的页码。`, true);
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

      <div className={`lecture-scroll${practice ? ' alone' : ''}`} ref={scroller}>
        {failed && <div className="lecture-wait" role="alert">
          <p>打不开这份讲义。请检查文件是否完整，或先解除密码保护。</p>
          <div className="btn-row">
            <button className="btn" onClick={() => setAttempt((n) => n + 1)}>重试</button>
            <button className="btn" onClick={pick}>换一份讲义</button>
          </div>
        </div>}
        {!failed && !doc && <p className="lecture-wait"><span className="text-shimmer">正在打开讲义…</span></p>}
        {doc && width > 0 &&
          Array.from({ length: doc.pageCount }, (_, i) => (
            <LecturePage
              key={`${file}-${i + 1}`}
              doc={doc}
              number={i + 1}
              width={width}
              ratio={ratio}
              marks={practice?.page === i + 1 ? NONE : (byPage.get(i + 1) ?? NONE)}
              cover={practice?.page === i + 1 ? covered : undefined}
              activeKey={active}
              onTap={onTap}
              onBlank={onBlank}
              onAdjust={onAdjust}
              onPicture={onPicture}
            />
          ))}
      </div>

      {selfTest && <PagePractice {...selfTest} onClose={() => setSelfTest(null)} />}
      <section className="tray" aria-label="做好的卡" aria-live="polite">
        {practice ? (
          <Drill
            key={`${practice.page}-${practice.weight}`}
            weight={practice.weight}
            steps={practice.steps}
            onCover={setCovered}
            onWeight={(w) => begin(practice, w)}
            onAnswer={(step, right) => void answered(step, right)}
            onDone={finish}
          />
        ) : (
        <>
        {items.length === 0 && doc && !round && unfit?.page !== page && (
          <p className="tray-empty">{hasKimiKey ? '点一句，自动出题。' : '点一句，再选要背的词。'}<br />也可以直接划字挖空，或框选图片。<br />做好卡片，就能自测这一页。</p>
        )}
        {unfit?.page === page && (
          <p className="tray-unfit" role="status">
            <b>第 {unfit.page} 页{(UNFIT[unfit.kind] ?? UNFIT.讲解)[0]}</b>
            {(UNFIT[unfit.kind] ?? UNFIT.讲解)[1]}
          </p>
        )}
        {round && <RoundEnd round={round} onAgain={(w) => begin(round.practice, w)} />}
        {due > 0 && (
          <button type="button" className={round ? 'recite-btn tray-due' : 'squish-btn tray-start'} onClick={() => onReview(lecture!.title, lecture!.file)}>
            复习本讲义 · {due} 张
          </button>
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
              onDrop={async () => {
                if (i.card && !(await confirm('删除这张卡？讲义原文会保留。', {
                  title: '删除卡片', kind: 'warning', okLabel: '删除', cancelLabel: '取消',
                }))) return;
                await drop(i);
              }}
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

const NO_COVER: DrillCover = { spans: [], pictures: [], questions: [] };

function RoundEnd({ round, onAgain }: { round: Round; onAgain: (weight: number) => void }) {
  const { practice, asked, right, had, made } = round;
  const { weight, steps } = practice;
  const unit = weight === 2 ? '问' : '处';
  const unasked = steps.length - asked;
  const passed = !unasked && right / asked >= PASS;
  const last = weight === WEIGHTS.length - 1;
  const next = passed && !last ? weight + 1 : weight;
  return (
    <div className="recited">
      <WeightPicker weight={next} onWeight={onAgain} />
      <p>
        {WEIGHTS[weight].name} {asked} {unit}，答对 {right} {unit}。
        {unasked
          ? `还有 ${unasked} ${unit}没考。`
          : passed
            ? last ? '这一页你能自己讲明白了。' : `下次从「${WEIGHTS[next].name}」开始。`
            : '不到四分之三，这一档再来一遍。'}
      </p>
      <button type="button" className="squish-btn tray-start" onClick={() => onAgain(next)}>
        {passed && !last ? `接着练：${WEIGHTS[next].name}` : '再来一遍'}
      </button>
      {asked > right && (
        <p>
          {made > 0 && `没答对的做成了 ${made} 张卡。`}
          {had > 0 && `${had} ${unit}本来就有卡。`}
        </p>
      )}
    </div>
  );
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
  if (state === 'asking') body = <div className="mini-face"><small>{item.quote}</small><span className="text-shimmer">正在制卡…</span></div>;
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
