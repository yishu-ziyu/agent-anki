import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { QuestionForm } from './QuestionForm.js';
import { ArrowLeft } from '../icons.js';
import { ipc } from '../ipc.js';
import { coverFromSelection, hasClue } from '../cover.js';
import { groupDecks } from '../deckLabel.js';
import type { CardCritique, CoveredSentence, DeckSummary } from '../types.js';

const DEFAULT_DECK = 'inbox';
const DECK_KEY = 'aa:make-deck';
const EXAMPLE = '利率上升时，已有债券的价格会下跌。';

type Review =
  | { kind: 'idle' }
  | { kind: 'looking' }
  | { kind: 'fine' }
  | { kind: 'failed' }
  | { kind: 'remark'; data: CardCritique; open: boolean };

interface Kept {
  id: string;
  /** Text before the covered part; for a question card this is the question. */
  before: string;
  target: string;
  after: string;
}

interface MakeViewProps {
  hasKimiKey: boolean;
  decks: DeckSummary[];
  initialDeckId?: string;
  backLabel?: string;
  /** Set when stepping out of a review or a deck to make a card. */
  onBack?: () => void;
  onDeleteCard: (cardId: string, onRestored?: () => void) => Promise<void>;
  onDataChanged: () => Promise<unknown>;
  onToast: (msg: string, isErr?: boolean) => void;
}

export function MakeView({
  hasKimiKey,
  decks,
  initialDeckId,
  backLabel,
  onBack,
  onDeleteCard,
  onDataChanged,
  onToast,
}: MakeViewProps) {
  const [cloze, setCloze] = useState(false);
  const [newDeck, setNewDeck] = useState<string | null>(null);
  const [picked, setPicked] = useState(() => initialDeckId ?? localStorage.getItem(DECK_KEY) ?? DEFAULT_DECK);
  useEffect(() => {
    if (initialDeckId) {
      setPicked(initialDeckId);
      localStorage.setItem(DECK_KEY, initialDeckId);
    }
  }, [initialDeckId]);
  const deckId = decks.some((d) => d.deckId === picked) ? picked : DEFAULT_DECK;
  const [text, setText] = useState('');
  const [cover, setCover] = useState<CoveredSentence | null>(null);
  const [asQuestion, setAsQuestion] = useState<{ question: string; answer: string } | null>(null);
  const [revealed, setRevealed] = useState(false);
  const [swiping, setSwiping] = useState(false);
  const [nudge, setNudge] = useState('');
  const [review, setReview] = useState<Review>({ kind: 'idle' });
  const [saving, setSaving] = useState(false);
  const [kept, setKept] = useState<Kept[]>([]);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const swipingRef = useRef(false);
  // Only the latest cover may receive a remark.
  const reviewRun = useRef(0);

  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    const fit = () => {
      el.style.height = 'auto';
      el.style.height = `${el.scrollHeight}px`;
    };
    fit();
    // A narrower window wraps the sentence onto more lines.
    let width = el.clientWidth;
    const watch = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      fit();
    });
    watch.observe(el);
    return () => watch.disconnect();
  }, [text, asQuestion, cloze]);

  const askForRemark = async (s: CoveredSentence) => {
    const run = ++reviewRun.current;
    if (!hasKimiKey) {
      setReview({ kind: 'idle' });
      return;
    }
    setReview({ kind: 'looking' });
    // Kimi allows few requests at once: skip covers that are replaced right away, and retry once.
    for (const wait of [500, 2500]) {
      await new Promise((done) => setTimeout(done, wait));
      if (run !== reviewRun.current) return;
      try {
        const data = await ipc.critiqueCoveredSentence(s);
        if (run !== reviewRun.current) return;
        setReview(data.hasIssue ? { kind: 'remark', data, open: false } : { kind: 'fine' });
        return;
      } catch {
        if (run !== reviewRun.current) return;
      }
    }
    setReview({ kind: 'failed' });
  };

  const uncover = () => {
    reviewRun.current++;
    setCover(null);
    setAsQuestion(null);
    setRevealed(false);
    setReview({ kind: 'idle' });
  };

  const coverSelection = () => {
    const el = inputRef.current;
    if (!el || el.selectionStart === el.selectionEnd) return;
    const next = coverFromSelection(el.value, el.selectionStart, el.selectionEnd);
    el.setSelectionRange(el.selectionEnd, el.selectionEnd);
    if (!next) return;
    if (!hasClue(next)) {
      setNudge('整句都盖住就没有线索了，留几个字。');
      return;
    }
    el.blur();
    setNudge('');
    setRevealed(false);
    setCover(next);
    void askForRemark(next);
  };

  // The swipe may end anywhere in the window, not just over the sentence.
  useEffect(() => {
    const finish = () => {
      if (!swipingRef.current) return;
      swipingRef.current = false;
      requestAnimationFrame(() => {
        coverSelection();
        setSwiping(false);
      });
    };
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    return () => {
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
    };
  });

  const keep = async () => {
    if (!cover || saving) return;
    setSaving(true);
    try {
      const saved = asQuestion
        ? await ipc.addCard({ deckId, ...asQuestion })
        : await ipc.addCoveredSentence(deckId, cover);
      setKept((prev) => [
        asQuestion
          ? { id: saved.id, before: `${asQuestion.question} `, target: asQuestion.answer, after: '' }
          : { id: saved.id, ...cover },
        ...prev,
      ]);
      setText('');
      uncover();
      requestAnimationFrame(() => inputRef.current?.focus());
      await onDataChanged();
    } catch (err) {
      onToast(String(err), true);
    } finally {
      setSaving(false);
    }
  };

  const takeBack = async (card: Kept) => {
    await onDeleteCard(card.id, () => {
      setKept((prev) => (prev.some((k) => k.id === card.id) ? prev : [card, ...prev]));
    });
    setKept((prev) => prev.filter((k) => k.id !== card.id));
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!cloze || !cover || e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'BUTTON' || tag === 'TEXTAREA' || tag === 'INPUT') return;
      if (e.code === 'Space') {
        e.preventDefault();
        setRevealed((v) => !v);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        void keep();
      } else if (e.key === 'Escape') {
        uncover();
        inputRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  const remark = review.kind === 'remark' ? review : null;
  const barClass = `ink${revealed ? ' open' : ''}${remark && !asQuestion ? ' marked' : ''}`;
  const bar = (label: string) => (
    <span
      className={barClass}
      role="button"
      tabIndex={0}
      aria-label={revealed ? `${label}，点一下重新盖住` : '盖住的部分，点一下揭开'}
      onClick={() => setRevealed((v) => !v)}
    >
      {label}
    </span>
  );

  const guide = nudge
    ? nudge
    : cover
      ? revealed
        ? '和你心里说的一样吗？'
        : '先在心里说出来，再点开黑条。'
      : text.trim()
        ? '用鼠标划过想记住的词。'
        : '';

  const deckPicker = !cloze && newDeck !== null ? (
    <div className="make-deck">
      <input className="input" aria-label="新卡组名称" autoFocus placeholder="新卡组名称" value={newDeck}
        onChange={(e) => setNewDeck(e.target.value)} />
      <button type="button" className="make-link" onClick={() => setNewDeck(null)}>取消</button>
    </div>
  ) : (
      <label className="make-deck">
        存入
        <select
          value={deckId}
          onChange={(e) => {
            if (!e.target.value) return setNewDeck('');
            setPicked(e.target.value);
            localStorage.setItem(DECK_KEY, e.target.value);
          }}
        >
          {!decks.some((d) => d.deckId === DEFAULT_DECK) && <option value={DEFAULT_DECK}>随手记的卡</option>}
          {groupDecks(decks).map(({ group, decks: inside }) => {
            const options = inside.map(({ deck, name }) => (
              <option key={deck.deckId} value={deck.deckId}>
                {deck.deckId === DEFAULT_DECK ? '随手记的卡' : name}
              </option>
            ));
            return group ? (
              <optgroup key={group} label={group}>
                {options}
              </optgroup>
            ) : (
              options
            );
          })}
          {!cloze && <option value="">＋ 新建卡组</option>}
        </select>
      </label>
  );

  return (
    <div className="page-wrap make">
      {onBack && (
        <button type="button" className="btn btn-sm make-back" onClick={onBack}>
          <ArrowLeft size={14} />
          {backLabel ?? '回到刚才那张，接着复习'}
        </button>
      )}
      <div hidden={cloze}>
        <QuestionForm
          deckId={newDeck?.trim() ?? deckId}
          onSaved={(id) => {
            setNewDeck(null);
            setPicked(id);
            localStorage.setItem(DECK_KEY, id);
          }}
          deckName={newDeck?.trim() ?? (deckId === DEFAULT_DECK ? '随手记的卡' : decks.find((d) => d.deckId === deckId)?.deckName ?? deckId)}
          onToast={onToast}
          onDataChanged={onDataChanged}
          onCloze={() => setCloze(true)}
        >
          {deckPicker}
        </QuestionForm>
      </div>
      {cloze && <>
        <header className="page-head">
          <h1 className="page-title">挖空制卡</h1>
          <button type="button" className="btn btn-sm" disabled={saving} onClick={() => setCloze(false)}>
            <ArrowLeft size={14} /> 返回问答卡
          </button>
        </header>
        {asQuestion ? (
          <div className="make-sheet as-question">
            <p className="make-line">{asQuestion.question}</p>
            <p className="make-line">{bar(asQuestion.answer)}</p>
          </div>
        ) : (
          <div className={`make-sheet${swiping ? ' swiping' : ''}`}>
            <textarea
              ref={inputRef}
              className="make-line make-input"
              rows={1}
              autoFocus
              spellCheck={false}
              aria-label="写一句你想记住的话"
              placeholder="写一句话，再划出要背的词"
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                setNudge('');
                if (cover) uncover();
              }}
              onPointerDown={(e) => {
                if (e.button !== 0) return;
                swipingRef.current = true;
                setSwiping(true);
              }}
              onKeyDown={(e) => {
                if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
                e.preventDefault();
                if (cover) void keep();
                else if (e.currentTarget.selectionStart !== e.currentTarget.selectionEnd) coverSelection();
                else if (text.trim()) setNudge('还差一步：用鼠标划过想记住的词。');
              }}
            />
            {cover && (
              <div className="make-line make-cover">
                {cover.before}
                {bar(cover.target)}
                {cover.after}
              </div>
            )}
          </div>
        )}

        <div className="make-guide" aria-live="polite">
          {guide && <span>{guide}</span>}
          {!text && kept.length === 0 && (
            <button
              type="button"
              className="make-link"
              onClick={() => {
                setText(EXAMPLE);
                inputRef.current?.focus();
              }}
            >
              用一句例子试试
            </button>
          )}
        </div>

        {deckPicker}

        {cover && (
          <>
            <div className="make-actions">
              <button type="button" className="squish-btn today-start" disabled={saving} onClick={() => void keep()}>
                留下这张
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => {
                  if (asQuestion) {
                    setAsQuestion(null);
                    setRevealed(false);
                  } else {
                    uncover();
                    inputRef.current?.focus();
                  }
                }}
              >
                {asQuestion ? '换回原来那句' : '重新遮'}
              </button>
            </div>

            {!asQuestion && (
              <div className="make-remark" aria-live="polite">
                {review.kind === 'looking' && <span className="text-shimmer">AI 在看这张卡…</span>}
                {review.kind === 'fine' && <span>AI 看过了，没有要改的。</span>}
                {review.kind === 'failed' && (
                  <span>
                    AI 这次没看成，不影响留下。
                    <button type="button" className="make-link" onClick={() => void askForRemark(cover)}>
                      再看一次
                    </button>
                  </span>
                )}
                {remark && !remark.open && (
                  <button type="button" className="make-link" onClick={() => setReview({ ...remark, open: true })}>
                    AI 有一条意见
                  </button>
                )}
                {remark?.open && (
                  <div className="make-note">
                    <p>{remark.data.comment}</p>
                    {remark.data.question && (
                      <p className="make-alt">
                        改问：<strong>{remark.data.question}</strong>
                      </p>
                    )}
                    <div className="btn-row">
                      {remark.data.question && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => {
                            setAsQuestion({ question: remark.data.question, answer: remark.data.answer });
                            setRevealed(false);
                          }}
                        >
                          换成这样问
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        onClick={() => {
                          reviewRun.current++;
                          setReview({ kind: 'idle' });
                        }}
                      >
                        不用
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </>
        )}

        {kept.length > 0 && (
          <section className="make-kept">
            <h2>刚才留下的</h2>
            {kept.map((k) => (
              <div key={k.id} className="make-kept-row">
                <p>
                  {k.before}
                  <span className="ink small">{k.target}</span>
                  {k.after}
                </p>
                <button type="button" className="make-link" onClick={() => void takeBack(k)}>
                  撤回
                </button>
              </div>
            ))}
          </section>
        )}
      </>}
    </div>
  );
}
