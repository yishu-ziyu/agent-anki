import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowUpRight, Check, Edit, MessageSquare, RotateCcw, Send, Trash2, Type, X } from '../icons.js';
import type {
  CardRewriteSuggestion,
  CardWithState,
  ReviewRating,
  TutorMessage,
} from '../types.js';
import { ipc } from '../ipc.js';
import { deckLabel } from '../deckLabel.js';
import { sessionCount, type SessionSize } from '../session.js';
import { DuePage } from './DuePage.js';
import { MarkdownText } from './MarkdownText.js';

import type { CjkFontName } from './SettingsView.js';

interface ReviewViewProps {
  cards: CardWithState[];
  /** Out of sight while the user makes a card or peeks at a lecture; keys are not for this page then. */
  paused: boolean;
  refreshToken: number;
  passFailMode: boolean;
  cjkFont: CjkFontName;
  returnLabel: string;
  hasKimiKey: boolean;
  dueLeft: number;
  sessionSize: SessionSize;
  onContinue: () => void;
  onExit: () => void;
  onOpenLecture: (file: string, page: number, cardId: string, quote?: string) => void;
  onDeleteCard: (cardId: string, onRestored?: (card: CardWithState) => void) => Promise<void>;
  onToggleCjkFont: () => void;
  onGoSettings: () => void;
  onDataChanged: () => Promise<unknown>;
  onToast: (msg: string, isErr?: boolean) => void;
}

function isVolatileStale(stampedAt?: string | null, volatile?: boolean): boolean {
  if (!volatile || !stampedAt) return false;
  const match = stampedAt.trim().match(/^(\d{4})-(\d{2})(?:-(\d{2}))?/);
  if (!match) return false;
  const y = Number(match[1]);
  const m = Number(match[2]) - 1;
  const d = match[3] ? Number(match[3]) : 1;
  const ts = Date.UTC(y, m, d);
  if (Number.isNaN(ts)) return false;
  const ageDays = (Date.now() - ts) / (1000 * 60 * 60 * 24);
  return ageDays > 180;
}

export function ReviewView({
  cards: initialCards,
  paused,
  refreshToken,
  passFailMode,
  cjkFont,
  returnLabel,
  hasKimiKey,
  dueLeft,
  sessionSize,
  onContinue,
  onExit,
  onOpenLecture,
  onDeleteCard,
  onToggleCjkFont,
  onGoSettings,
  onDataChanged,
  onToast,
}: ReviewViewProps) {
  const [queue, setQueue] = useState<CardWithState[]>(initialCards);
  const [retryLater, setRetryLater] = useState<CardWithState[]>([]);
  const [index, setIndex] = useState(0);
  const [revealed, setRevealed] = useState(false);
  const [plain, setPlain] = useState(false);
  const [missing, setMissing] = useState<string>();
  const [submitting, setSubmitting] = useState(false);
  const [history, setHistory] = useState<{ id: string; rating: ReviewRating }[]>([]);
  const [canUndo, setCanUndo] = useState(false);
  const [nudgeCard, setNudgeCard] = useState<CardWithState | null>(null);
  const [editing, setEditing] = useState(false);
  const [editQ, setEditQ] = useState('');
  const [editA, setEditA] = useState('');
  const [editHint, setEditHint] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);

  const [tutorOpen, setTutorOpen] = useState(false);
  const [tutorMsgs, setTutorMsgs] = useState<TutorMessage[]>([]);
  const [tutorLoading, setTutorLoading] = useState(false);
  const [tutorInput, setTutorInput] = useState('');
  const [personalAnchor, setPersonalAnchor] = useState('');
  const [suggestion, setSuggestion] = useState<CardRewriteSuggestion | null>(null);
  const [applyingSuggestion, setApplyingSuggestion] = useState(false);
  const [appliedOnce, setAppliedOnce] = useState(false);

  const shownAt = useRef<number>(Date.now());
  const tutorEndRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setQueue(initialCards);
    setRetryLater([]);
    setIndex(0);
    setRevealed(false);
    setEditing(false);
    setTutorOpen(false);
    setTutorMsgs([]);
    setSuggestion(null);
    setAppliedOnce(false);
    setNudgeCard(null);
    setHistory([]);
    setCanUndo(false);
    shownAt.current = Date.now();
  }, [initialCards]);

  // Time spent making a card or checking a lecture is not time spent on this card;
  // also sync edits/deletions made while away so the review queue stays up to date.
  useEffect(() => {
    if (paused) return;
    shownAt.current = Date.now();
    let live = true;
    void ipc
      .getCards(undefined, 'all')
      .then((all) => {
        if (!live) return;
        const byId = new Map(all.map((c) => [c.id, c]));
        setQueue((prev) =>
          prev.flatMap((c, i) => {
            if (i < index) return [byId.get(c.id) ?? c];
            const fresh = byId.get(c.id);
            return fresh ? [fresh] : [];
          })
        );
        setRetryLater((prev) => prev.flatMap((c) => (byId.has(c.id) ? [byId.get(c.id)!] : [])));
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [paused, refreshToken]);

  const current = queue[index] ?? null;
  const activeCardIdRef = useRef<string | null>(current?.id ?? null);
  activeCardIdRef.current = current?.id ?? null;

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
  }, [index]);

  useEffect(() => {
    tutorEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [tutorMsgs, suggestion, tutorLoading]);

  const resetCardUi = () => {
    setRevealed(false);
    setEditing(false);
    setTutorOpen(false);
    setTutorMsgs([]);
    setTutorInput('');
    setPersonalAnchor('');
    setSuggestion(null);
    setAppliedOnce(false);
    shownAt.current = Date.now();
  };

  const handleStartEdit = () => {
    if (!current) return;
    setEditQ(current.question);
    setEditA(current.answer);
    setEditHint(current.hint ?? '');
    setEditing(true);
    setRevealed(true);
  };

  const handleSaveInlineEdit = async () => {
    if (!current || savingEdit) return;
    if (!editQ.trim() || !editA.trim()) {
      onToast('问题和答案不能为空', true);
      return;
    }
    setSavingEdit(true);
    try {
      const updated = await ipc.updateCard(current.id, {
        question: editQ.trim(),
        answer: editA.trim(),
        hint: editHint.trim(),
      });
      setQueue((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
      setRetryLater((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
      setEditing(false);
      onToast('卡片已更新，复习进度不变');
      void onDataChanged();
    } catch (err) {
      onToast(String(err), true);
    } finally {
      setSavingEdit(false);
    }
  };

  const handleDeleteCurrent = async () => {
    if (!current) return;
    const removedId = current.id;
    const atIndex = index;
    const wasRevealed = revealed;
    await onDeleteCard(removedId, (restored) => {
      setQueue((prev) => {
        if (prev.some((c, i) => i >= atIndex && c.id === restored.id)) return prev;
        const next = [...prev];
        next.splice(Math.min(atIndex, next.length), 0, restored);
        return next;
      });
      setIndex(atIndex);
      setRevealed(wasRevealed);
    });
    setQueue((prev) => prev.filter((c, i) => i < atIndex || c.id !== removedId));
    setRetryLater((prev) => prev.filter((c) => c.id !== removedId));
    resetCardUi();
  };

  const handleGrade = async (rating: ReviewRating) => {
    if (!current || submitting) return;
    setSubmitting(true);
    const elapsed = Date.now() - shownAt.current;
    try {
      const updated = await ipc.reviewCard(current.id, rating, elapsed);
      setCanUndo(true);
      setHistory((h) => [...h, { id: current.id, rating }]);

      if (rating === 'again') {
        setNudgeCard(updated.isLeech ? updated : null);
        const remainingAhead = queue.length - 1 - index;
        if (remainingAhead >= 2) {
          setQueue((prev) => {
            const next = [...prev];
            next[index] = updated;
            const insertAt = Math.min(next.length, index + 3);
            next.splice(insertAt, 0, updated);
            return next;
          });
        } else {
          setQueue((prev) => {
            const next = [...prev];
            next[index] = updated;
            return next;
          });
          setRetryLater((prev) =>
            prev.some((c) => c.id === updated.id)
              ? prev.map((c) => (c.id === updated.id ? updated : c))
              : [...prev, updated]
          );
        }
      } else {
        setNudgeCard(null);
      }

      setIndex((i) => i + 1);
      resetCardUi();
      void onDataChanged();
    } catch (err) {
      onToast(String(err), true);
    } finally {
      setSubmitting(false);
    }
  };

  const handleUndo = async () => {
    if (!canUndo || submitting) return;
    setSubmitting(true);
    try {
      const undone = await ipc.undoLastReview();
      if (!undone) return;
      const targetIdx = Math.max(0, index - 1);
      setIndex(targetIdx);
      setHistory((h) => h.slice(0, -1));
      if (undone.card) {
        setQueue((prev) => {
          const next = prev.filter((c, i) => i <= targetIdx || c.id !== undone.card!.id);
          next[targetIdx] = undone.card!;
          return next;
        });
        setRetryLater((prev) => prev.filter((c) => c.id !== undone.card!.id));
      }
      setRevealed(true);
      setCanUndo(false);
      onToast('已撤销上一张评分');
      void onDataChanged();
    } catch (err) {
      onToast(String(err), true);
    } finally {
      setSubmitting(false);
    }
  };

  const openTutorAndAsk = async (
    mode: 'explain' | 'rephrase' | 'rewrite' | 'chat',
    userText?: string
  ) => {
    if (!current || tutorLoading) return;
    setTutorOpen(true);
    setRevealed(true);

    const nextMsgs: TutorMessage[] = userText
      ? [...tutorMsgs, { role: 'user', content: userText }]
      : [...tutorMsgs];

    if (userText) {
      setTutorMsgs(nextMsgs);
      setTutorInput('');
    } else if (mode === 'explain') {
      setTutorMsgs([...nextMsgs, { role: 'user', content: '用直白因果讲透这张卡的核心机制' }]);
    } else if (mode === 'rephrase') {
      setTutorMsgs([...nextMsgs, { role: 'user', content: '出个场景考考我的理解' }]);
    } else if (mode === 'rewrite') {
      const anchorNote = personalAnchor.trim() ? `（个人场景：${personalAnchor.trim()}）` : '';
      setTutorMsgs([
        ...nextMsgs,
        { role: 'user', content: `按制卡原则诊断并重构这张卡${anchorNote}` },
      ]);
    }

    const reqCardId = current.id;
    setTutorLoading(true);
    try {
      const res = await ipc.tutorCard(
        reqCardId,
        nextMsgs,
        mode,
        mode === 'rewrite' ? personalAnchor : undefined
      );
      if (activeCardIdRef.current !== reqCardId) return;
      setTutorMsgs((prev) => [...prev, { role: 'assistant', content: res.reply }]);
      if (res.suggestion && (!res.suggestion.targetCardId || res.suggestion.targetCardId === reqCardId)) {
        setSuggestion({ ...res.suggestion, targetCardId: reqCardId });
        setAppliedOnce(false);
      }
      if (res.mistakeLogged) {
        onToast('已记录本次混淆点，下次卡壳会自动结合提示');
      }
    } catch (err) {
      if (activeCardIdRef.current !== reqCardId) return;
      setTutorMsgs((prev) => [...prev, { role: 'assistant', content: String(err) }]);
    } finally {
      if (activeCardIdRef.current === reqCardId) {
        setTutorLoading(false);
      }
    }
  };

  const handleApplySuggestion = async () => {
    if (!current || !suggestion || applyingSuggestion) return;
    if (suggestion.targetCardId && suggestion.targetCardId !== current.id) {
      onToast('卡片已切换，已阻止将旧建议写错到当前卡', true);
      return;
    }
    setApplyingSuggestion(true);
    try {
      if (suggestion.splitCards && suggestion.splitCards.length >= 2) {
        const res = await ipc.splitCard(current.id, suggestion.splitCards);
        setQueue((prev) => {
          const withoutRetired = prev.filter((c) => c.id !== res.retiredCardId);
          const nextQ = [...withoutRetired];
          res.createdCards.forEach((child, i) => {
            const pos = Math.min(index + 1 + i * 2, nextQ.length);
            nextQ.splice(pos, 0, child);
          });
          return nextQ;
        });
        setAppliedOnce(true);
        setRevealed(false);
        setTutorOpen(false);
        setSuggestion(null);
        onToast(`已将原卡退役并拆分为 ${res.createdCards.length} 张原子新卡`);
        void onDataChanged();
      } else {
        const updated = await ipc.updateCard(current.id, {
          question: suggestion.question,
          answer: suggestion.answer,
          hint: suggestion.hint,
        });
        setQueue((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
        setAppliedOnce(true);
        onToast('已写回本地 .md 文件，FSRS 复习进度已保留');
        void onDataChanged();
      }
    } catch (err) {
      onToast(String(err), true);
    } finally {
      setApplyingSuggestion(false);
    }
  };

  // Zero-lag keyboard review shortcuts
  useEffect(() => {
    if (paused || editing) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (!current) return;

      if (e.code === 'Space' && !revealed) {
        e.preventDefault();
        setRevealed(true);
      } else if (revealed && e.key === '1') {
        e.preventDefault();
        void handleGrade('again');
      } else if (revealed && e.key === '2') {
        e.preventDefault();
        void handleGrade(passFailMode ? 'good' : 'hard');
      } else if (revealed && !passFailMode && e.key === '3') {
        e.preventDefault();
        void handleGrade('good');
      } else if (revealed && !passFailMode && e.key === '4') {
        e.preventDefault();
        void handleGrade('easy');
      } else if (hasKimiKey && revealed && (e.key === 't' || e.key === 'T')) {
        e.preventDefault();
        setTutorOpen((o) => !o);
      } else if ((e.key === 'z' || e.key === 'Z') && canUndo) {
        e.preventDefault();
        void handleUndo();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  // A forgotten card comes back later in the queue or in retryLater, so count cards, not queue slots.
  const left = new Set([...queue.slice(index).map((c) => c.id), ...retryLater.map((c) => c.id)]);
  const done = new Set(history.map((h) => h.id).filter((id) => !left.has(id)));
  const total = left.size + done.size;
  const progressPct = total > 0 ? Math.round((done.size / total) * 100) : 100;

  if (!current) {
    if (retryLater.length > 0) {
      return (
        <div className="review-wrap" hidden={paused}>
          <header className="surface-bar clean" data-tauri-drag-region />
          <div className="finish">
            <h1 className="today-title">还有 {retryLater.length} 张没记住</h1>
            <p className="today-sub">
              先停两秒再重练这 {retryLater.length} 张，避免刚看完答案顺口背出来。
            </p>
            <div className="btn-row today-actions">
              <button
                type="button"
                className="squish-btn today-start"
                autoFocus
                onClick={() => {
                  setQueue(retryLater);
                  setRetryLater([]);
                  setIndex(0);
                  resetCardUi();
                }}
              >
                重练这 {retryLater.length} 张
              </button>
              <button type="button" className="btn btn-ghost" onClick={onExit}>
                {returnLabel}
              </button>
            </div>
          </div>
        </div>
      );
    }
    const forgotten = new Set(history.filter((h) => h.rating === 'again').map((h) => h.id)).size;
    const firstTry = done.size - forgotten;
    const next = sessionCount(sessionSize, dueLeft);
    return (
      <div className="review-wrap" hidden={paused}>
        <header className="surface-bar clean" data-tauri-drag-region />
        <div className="finish">
          <h1 className="today-title">这组刷完了</h1>
          <p className="today-sub">
            {forgotten === 0
              ? `${done.size} 张全都记得。`
              : `${done.size} 张里，${firstTry} 张一次就想起来，${forgotten} 张多练了几遍。`}
          </p>
          <div className="btn-row today-actions">
            <button type="button" className="squish-btn today-start" autoFocus onClick={onExit}>
              {returnLabel}
            </button>
            {next > 0 && (
              <button type="button" className="btn btn-ghost" onClick={onContinue}>
                再刷 {next} 张
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  const { group, name } = deckLabel(current.deckName);
  const lectureFile = current.meta?.lecture;
  const lecturePage = current.meta?.page;
  // Imported cards carry their own deck name as the source, which the top bar already shows.
  const hasPage = Boolean(lectureFile && lecturePage && (current.meta?.blank || (current.meta?.io && current.meta.region)));
  const inPage = hasPage && !plain && missing !== current.id && !editing;
  const source = current.source && current.source !== current.deckName ? current.source : null;
  const stampedAt = current.meta?.stampedAt;
  const againHint = queue.length - 1 - index >= 2 ? '稍后再练' : '本组末重练';
  const grades: { rating: ReviewRating; label: string; interval: string; tone: string }[] = passFailMode
    ? [
        { rating: 'again', label: '没记住', interval: againHint, tone: ' again' },
        { rating: 'good', label: '记住了', interval: current.intervalPreview.good, tone: ' good' },
      ]
    : [
        { rating: 'again', label: '没记住', interval: againHint, tone: ' again' },
        { rating: 'hard', label: '吃力', interval: current.intervalPreview.hard, tone: '' },
        { rating: 'good', label: '记住了', interval: current.intervalPreview.good, tone: ' good' },
        { rating: 'easy', label: '轻松', interval: current.intervalPreview.easy, tone: '' },
      ];

  return (
    <div className="review-wrap" hidden={paused}>
      <header className="surface-bar clean" data-tauri-drag-region>
        <div className="crumbs">
          <button type="button" className="icon-btn" title={returnLabel} aria-label={returnLabel} onClick={onExit}>
            <ArrowLeft size={16} />
          </button>
          <span className="review-deck">{group ? `${group} / ${name}` : name}</span>
          {current.isLeech && <span className="pill leech">忘过 {current.fsrs.lapses} 次</span>}
        </div>
        <div className="btn-row">
          {canUndo && (
            <button type="button" className="btn btn-sm btn-ghost" onClick={handleUndo}>
              <RotateCcw size={14} />
              撤销评分 <span className="kbd">Z</span>
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            title="当场修改这张卡"
            aria-label="修改这张卡"
            onClick={() => (editing ? setEditing(false) : handleStartEdit())}
          >
            <Edit size={16} />
          </button>
          <button
            type="button"
            className="icon-btn"
            title="删除这张卡（可撤销）"
            aria-label="删除这张卡"
            onClick={() => void handleDeleteCurrent()}
          >
            <Trash2 size={16} />
          </button>
          <button
            type="button"
            className="icon-btn"
            title={cjkFont === 'songti' ? '换成霞鹜文楷' : '换成宋体'}
            aria-label="切换中文字体"
            onClick={onToggleCjkFont}
          >
            <Type size={16} />
          </button>
          <span className="review-left">还剩 {left.size} 张</span>
        </div>
      </header>

      <div
        className="progress-rail"
        role="progressbar"
        aria-label="本组进度"
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={done.size}
      >
        <div className="progress-fill" style={{ width: `${progressPct}%` }} />
      </div>

      <div className={`review-grid${tutorOpen ? ' split' : ''}`}>
        <main className="review-stage">
          {hasPage && !editing && <div className="due-mode">
            <span>{missing === current.id ? '原页定位失败，已显示卡片' : '第 ' + lecturePage + ' 页 · 评分会安排下次复习'}</span>
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => {
              setMissing(undefined);
              setPlain(inPage);
            }}>{inPage ? '切到卡片' : '回原页'}</button>
          </div>}
          <div className={inPage ? 'due-layout' : 'review-scroll'} ref={scrollRef}>
            {inPage && <DuePage key={lectureFile} card={current} revealed={revealed}
              reveal={() => setRevealed(true)} fallback={() => setMissing(current.id)} />}
            <article className="study-column selectable" hidden={inPage && !!current.meta?.io && !revealed}>
              {editing ? (
                <div className="panel review-inline-edit">
                  <div className="field">
                    <label>问题</label>
                    <textarea
                      className="textarea"
                      style={{ minHeight: 72 }}
                      value={editQ}
                      onChange={(e) => setEditQ(e.target.value)}
                      autoFocus
                    />
                  </div>
                  <div className="field">
                    <label>答案</label>
                    <textarea
                      className="textarea"
                      style={{ minHeight: 80 }}
                      value={editA}
                      onChange={(e) => setEditA(e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label>记忆提示（可选）</label>
                    <input
                      className="input"
                      value={editHint}
                      onChange={(e) => setEditHint(e.target.value)}
                    />
                  </div>
                  <div className="btn-row">
                    <button
                      type="button"
                      className="squish-btn btn-sm"
                      disabled={savingEdit}
                      onClick={() => void handleSaveInlineEdit()}
                    >
                      {savingEdit ? '正在保存…' : '保存修改（保留进度）'}
                    </button>
                    <button type="button" className="btn btn-sm" onClick={() => setEditing(false)}>
                      取消
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  {(!inPage || !current.meta?.io) && <MarkdownText
                    text={current.question}
                    className="study-question"
                    occlusion={current.meta?.io}
                    revealed={revealed}
                    cardKey={current.id}
                  />}

                  {revealed && (
                    <div className="study-reveal">
                      <div className="study-divider" />
                      {(!inPage || !current.meta?.io) && <MarkdownText
                        text={current.answer}
                        className="study-answer"
                        occlusion={current.meta?.io}
                        revealed={true}
                        cardKey={`${current.id}:ans`}
                      />}

                      {current.hint && <div className="study-hint">{current.hint}</div>}

                      {(lectureFile && lecturePage || source || stampedAt) && (
                        <div className="study-source">
                          {lectureFile && lecturePage ? (
                            <button
                              type="button"
                              className="source-link"
                              onClick={() => onOpenLecture(lectureFile, lecturePage, current.id, current.meta?.quote)}
                            >
                              来源：{source ?? `讲义第 ${lecturePage} 页`}
                              <ArrowUpRight size={13} />
                            </button>
                          ) : (
                            source && <span>来源：{source}</span>
                          )}
                          {stampedAt && (
                            <span>
                              记于 {stampedAt}
                              {isVolatileStale(stampedAt, current.meta?.volatile) && '，已超过半年，留意是否过时'}
                            </span>
                          )}
                        </div>
                      )}

                      {hasKimiKey && !tutorOpen && (
                        <button type="button" className="ask-line" onClick={() => setTutorOpen(true)}>
                          <MessageSquare size={16} />
                          没懂，聊一下 <span className="kbd">T</span>
                        </button>
                      )}
                    </div>
                  )}
                </>
              )}
            </article>

            {hasKimiKey && nudgeCard && !tutorOpen && (
              <div className="leech-nudge">
                <span>上一张已经忘过 {nudgeCard.fsrs.lapses} 次，可能是卡片本身不好记。</span>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    const target = nudgeCard;
                    setNudgeCard(null);
                    setQueue((prev) => {
                      const nextQ = [...prev];
                      nextQ.splice(index, 0, target);
                      return nextQ;
                    });
                    setRevealed(true);
                    setTutorOpen(true);
                  }}
                >
                  改改这张卡
                </button>
              </div>
            )}
          </div>

          <div className="review-dock">
            {!revealed ? (
              <button type="button" className="dock-btn grade" onClick={() => setRevealed(true)}>
                显示答案 <span className="kbd">空格</span>
              </button>
            ) : (
              grades.map((g, i) => (
                <button
                  key={g.rating}
                  type="button"
                  className={`dock-btn grade${g.tone}`}
                  disabled={submitting}
                  title={g.rating === 'again' ? g.interval : `${g.interval}后再复习`}
                  onClick={() => handleGrade(g.rating)}
                >
                  <span>{g.label}</span>
                  <span className="btn-interval">{g.interval}{g.rating !== 'again' && '后'}</span>
                  <span className="kbd">{i + 1}</span>
                </button>
              ))
            )}
          </div>
        </main>

        {tutorOpen && (
          <aside className="tutor-pane" aria-label="Kimi 私教伴学">
            <div className="tutor-head">
              <span>和 Kimi 聊这张卡</span>
              <button
                type="button"
                className="icon-btn"
                aria-label="关闭 Kimi 面板"
                onClick={() => setTutorOpen(false)}
              >
                <X size={16} />
              </button>
            </div>

            <div className="tutor-scroll selectable">
              {!hasKimiKey && (
                <div className="notice" style={{ marginBottom: 0 }}>
                  尚未配置 Kimi Code 套餐密钥。填入后即可在这里讲透概念并一键改写卡片。
                  <div style={{ marginTop: 8 }}>
                    <button type="button" className="btn btn-sm" onClick={onGoSettings}>
                      去设置填写密钥
                    </button>
                  </div>
                </div>
              )}

              {tutorMsgs.length === 0 ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div style={{ fontSize: 13, color: 'var(--muted-fg)' }}>
                    卡在哪儿直接问，或用自己的话讲一遍。
                  </div>
                  <button
                    type="button"
                    className="quick-chip"
                    disabled={tutorLoading}
                    onClick={() => openTutorAndAsk('explain')}
                  >
                    讲讲为什么
                  </button>
                  <button
                    type="button"
                    className="quick-chip"
                    disabled={tutorLoading}
                    onClick={() => openTutorAndAsk('rephrase')}
                  >
                    出个场景考考我
                  </button>
                  <input
                    className="input"
                    style={{ fontSize: 12.5, marginTop: 4 }}
                    placeholder="可以补一句你自己的真实场景"
                    value={personalAnchor}
                    onChange={(e) => setPersonalAnchor(e.target.value)}
                  />
                  <button
                    type="button"
                    className="quick-chip"
                    disabled={tutorLoading}
                    onClick={() => openTutorAndAsk('rewrite')}
                  >
                    这张不好记，帮我改
                  </button>
                </div>
              ) : (
                tutorMsgs.map((m, i) => (
                  <div key={i} className={`msg${m.role === 'user' ? ' user' : ''}`}>
                    <MarkdownText text={m.content} />
                  </div>
                ))
              )}

              {tutorLoading && (
                <div className="msg">
                  <span className="text-shimmer">Kimi 正在思考…</span>
                </div>
              )}

              {suggestion && (
                <div className="sug-box">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <strong>
                      {suggestion.splitCards && suggestion.splitCards.length >= 2
                        ? `建议拆为 ${suggestion.splitCards.length} 张原子卡`
                        : '建议写回本地 .md 卡片'}
                    </strong>
                    <span className="pill">
                      {suggestion.splitCards && suggestion.splitCards.length >= 2
                        ? '原卡退役保留历史'
                        : '保留 FSRS 排期'}
                    </span>
                  </div>
                  {suggestion.diagnosis && (
                    <div className="field-help" style={{ color: 'var(--fg-soft)' }}>
                      诊断：{suggestion.diagnosis}
                    </div>
                  )}
                  {suggestion.splitCards && suggestion.splitCards.length >= 2 ? (
                    suggestion.splitCards.map((sc, i) => (
                      <div key={i} className="sug-field">
                        <span>子卡 #{i + 1}{sc.rationale ? ` · ${sc.rationale}` : ''}</span>
                        <div style={{ fontWeight: 600, marginBottom: 4 }}>Q: {sc.question}</div>
                        <div>A: {sc.answer}</div>
                        {sc.hint && <div className="field-help" style={{ marginTop: 2 }}>Hint: {sc.hint}</div>}
                      </div>
                    ))
                  ) : (
                    <>
                      {suggestion.question && (
                        <div className="sug-field">
                          <span>新问题</span>
                          {suggestion.question}
                        </div>
                      )}
                      {suggestion.answer && (
                        <div className="sug-field">
                          <span>新答案</span>
                          {suggestion.answer}
                        </div>
                      )}
                      {suggestion.hint && (
                        <div className="sug-field">
                          <span>记忆提示</span>
                          {suggestion.hint}
                        </div>
                      )}
                    </>
                  )}
                  <button
                    type="button"
                    className={appliedOnce ? 'btn btn-sm btn-ok' : 'squish-btn btn-sm'}
                    disabled={applyingSuggestion || appliedOnce}
                    onClick={handleApplySuggestion}
                  >
                    {appliedOnce ? (
                      <>
                        <Check size={13} /> 已应用到本地 .md
                      </>
                    ) : applyingSuggestion ? (
                      '正在写入…'
                    ) : suggestion.splitCards && suggestion.splitCards.length >= 2 ? (
                      `拆成 ${suggestion.splitCards.length} 张原子卡（原卡退役）`
                    ) : (
                      '写回 .md（保留进度）'
                    )}
                  </button>
                </div>
              )}

              <div ref={tutorEndRef} />
            </div>

            <form
              className="tutor-composer-wrap"
              onSubmit={(e) => {
                e.preventDefault();
                if (!tutorInput.trim() || tutorLoading) return;
                void openTutorAndAsk('chat', tutorInput.trim());
              }}
            >
              <div className="pill-composer">
                <input
                  placeholder="继续问…"
                  value={tutorInput}
                  onChange={(e) => setTutorInput(e.target.value)}
                  disabled={tutorLoading}
                />
                <button
                  type="submit"
                  className="send-circle"
                  aria-label="发送给 Kimi"
                  disabled={tutorLoading || !tutorInput.trim()}
                >
                  <Send size={13} />
                </button>
              </div>
            </form>
          </aside>
        )}
      </div>
    </div>
  );
}
