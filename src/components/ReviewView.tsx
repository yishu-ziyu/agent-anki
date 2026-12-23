import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Check, MessageSquare, RotateCcw, Send, Type, X } from 'lucide-react';
import type {
  CardRewriteSuggestion,
  CardWithState,
  ReviewRating,
  TutorMessage,
} from '../types.js';
import { ipc } from '../ipc.js';
import { MarkdownText } from './MarkdownText.js';

import type { CjkFontName } from './SettingsView.js';

interface ReviewViewProps {
  cards: CardWithState[];
  passFailMode: boolean;
  cjkFont: CjkFontName;
  hasKimiKey: boolean;
  title: string;
  onExit: () => void;
  onToggleCjkFont: () => void;
  onGoSettings: () => void;
  onDataChanged: () => Promise<void>;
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
  passFailMode,
  cjkFont,
  hasKimiKey,
  title,
  onExit,
  onToggleCjkFont,
  onGoSettings,
  onDataChanged,
  onToast,
}: ReviewViewProps) {
  const [queue, setQueue] = useState<CardWithState[]>(initialCards);
  const [index, setIndex] = useState(0);
  const [revealed, setRevealed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [reviewedCount, setReviewedCount] = useState(0);
  const [canUndo, setCanUndo] = useState(false);
  const [nudgeCard, setNudgeCard] = useState<CardWithState | null>(null);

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

  useEffect(() => {
    setQueue(initialCards);
    setIndex(0);
    setRevealed(false);
    setTutorOpen(false);
    setTutorMsgs([]);
    setSuggestion(null);
    setAppliedOnce(false);
    setNudgeCard(null);
    shownAt.current = Date.now();
  }, [initialCards]);

  const current = queue[index] ?? null;
  const activeCardIdRef = useRef<string | null>(current?.id ?? null);
  activeCardIdRef.current = current?.id ?? null;

  useEffect(() => {
    tutorEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [tutorMsgs, suggestion, tutorLoading]);

  const resetCardUi = () => {
    setRevealed(false);
    setTutorOpen(false);
    setTutorMsgs([]);
    setTutorInput('');
    setPersonalAnchor('');
    setSuggestion(null);
    setAppliedOnce(false);
    shownAt.current = Date.now();
  };

  const handleGrade = async (rating: ReviewRating) => {
    if (!current || submitting) return;
    setSubmitting(true);
    const elapsed = Date.now() - shownAt.current;
    try {
      const updated = await ipc.reviewCard(current.id, rating, elapsed);
      setCanUndo(true);
      setReviewedCount((c) => c + 1);

      if (rating === 'again') {
        setNudgeCard(updated.isLeech ? updated : null);
        setQueue((prev) => {
          const next = [...prev];
          next[index] = updated;
          const insertAt = Math.min(next.length, index + 3);
          next.splice(insertAt, 0, updated);
          return next;
        });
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
      setReviewedCount((c) => Math.max(0, c - 1));
      if (undone.card) {
        setQueue((prev) => {
          const next = [...prev];
          next[targetIdx] = undone.card!;
          return next;
        });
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
      } else if (revealed && (e.key === 't' || e.key === 'T')) {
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

  const progressPct = queue.length > 0 ? Math.min(100, Math.round((index / queue.length) * 100)) : 100;

  if (!current) {
    return (
      <div className="review-wrap">
        <header className="surface-bar" data-tauri-drag-region>
          <button type="button" className="btn btn-sm btn-ghost" onClick={onExit}>
            <ArrowLeft size={14} />
            返回今日复习
          </button>
          <span className="rail-count">本轮已完成 {reviewedCount} 张</span>
        </header>
        <div className="review-stage">
          <div className="study-column empty-box">
            <h3>这一组复习完成了</h3>
            <p>本轮共完成 {reviewedCount} 次回忆练习，排期与同步事件已写入本地数据库。</p>
            <button type="button" className="squish-btn" onClick={onExit}>
              回到今日概览
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="review-wrap">
      <header className="surface-bar" data-tauri-drag-region>
        <div className="crumbs">
          <button type="button" className="btn btn-sm btn-ghost" onClick={onExit}>
            <ArrowLeft size={14} />
            返回
          </button>
          <span>{title || current.deckName}</span>
          {current.isLeech && <span className="pill leech">累计遗忘 {current.fsrs.lapses} 次</span>}
        </div>
        <div className="btn-row">
          <button
            type="button"
            className="icon-btn"
            title={cjkFont === 'songti' ? '切换为霞鹜文楷 (LXGW WenKai)' : '切换为宋体-简 (Songti SC)'}
            aria-label="切换中文字体"
            onClick={onToggleCjkFont}
          >
            <Type size={15} />
          </button>
          {canUndo && (
            <button type="button" className="btn btn-sm btn-ghost" onClick={handleUndo}>
              <RotateCcw size={13} />
              撤销 <span className="kbd">Z</span>
            </button>
          )}
          <span className="rail-count">
            {Math.min(index + 1, queue.length)} / {queue.length}
          </span>
        </div>
      </header>

      <div className="progress-rail">
        <div className="progress-fill" style={{ width: `${progressPct}%` }} />
      </div>

      <div className={`review-grid${tutorOpen ? ' split' : ''}`}>
        <main className="review-stage">
          <article className="study-column selectable">
            <MarkdownText
              text={current.question}
              className="study-question"
              occlusion={current.meta?.io}
              revealed={revealed}
              cardKey={current.id}
            />

            {revealed && (
              <div className="study-reveal">
                <div className="study-divider" />
                <MarkdownText
                  text={current.answer}
                  className="study-answer"
                  occlusion={current.meta?.io}
                  revealed={true}
                  cardKey={`${current.id}:ans`}
                />

                {current.hint && (
                  <div className="study-hint">
                    <strong>记忆提示：</strong>
                    {current.hint}
                  </div>
                )}

                {(current.source || current.meta?.stampedAt) && (
                  <div className="study-source">
                    {current.source && <span>来源：{current.source}</span>}
                    {current.source && current.meta?.stampedAt && <span> · </span>}
                    {current.meta?.stampedAt && (
                      <span>
                        时间戳：{current.meta.stampedAt}
                        {current.meta.volatile ? '（易过时）' : ''}
                      </span>
                    )}
                    {isVolatileStale(current.meta?.stampedAt, current.meta?.volatile) && (
                      <span> · 已超 6 个月，注意核对是否过时</span>
                    )}
                  </div>
                )}
              </div>
            )}
          </article>

          {!revealed ? (
            <div className="study-controls centered">
              <button
                type="button"
                className="squish-btn"
                onClick={() => setRevealed(true)}
              >
                显示答案 <span className="kbd">Space</span>
              </button>
            </div>
          ) : (
            <div className="study-controls">
              <div className="btn-row">
                <button
                  type="button"
                  className="btn btn-danger"
                  disabled={submitting}
                  onClick={() => handleGrade('again')}
                >
                  没记住 <span className="btn-interval">{current.intervalPreview.again}</span>
                  <span className="kbd">1</span>
                </button>
                {!passFailMode && (
                  <button
                    type="button"
                    className="btn"
                    disabled={submitting}
                    onClick={() => handleGrade('hard')}
                  >
                    吃力 <span className="btn-interval">{current.intervalPreview.hard}</span>
                    <span className="kbd">2</span>
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-ok"
                  disabled={submitting}
                  onClick={() => handleGrade('good')}
                >
                  记住了 <span className="btn-interval">{current.intervalPreview.good}</span>
                  <span className="kbd">{passFailMode ? '2' : '3'}</span>
                </button>
                {!passFailMode && (
                  <button
                    type="button"
                    className="btn"
                    disabled={submitting}
                    onClick={() => handleGrade('easy')}
                  >
                    轻松 <span className="btn-interval">{current.intervalPreview.easy}</span>
                    <span className="kbd">4</span>
                  </button>
                )}
              </div>

              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => setTutorOpen((o) => !o)}
              >
                <MessageSquare size={14} />
                {tutorOpen ? '收起 Kimi' : '没懂，聊一下'} <span className="kbd">T</span>
              </button>
            </div>
          )}

          {nudgeCard && !tutorOpen && (
            <div className="leech-nudge">
              <span>上一张卡已累计遗忘 {nudgeCard.fsrs.lapses} 次，已记录本次遗忘；可直接召回诊断重构：</span>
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
                打开重构诊断
              </button>
            </div>
          )}
        </main>

        {tutorOpen && (
          <aside className="tutor-pane" aria-label="Kimi 私教伴学">
            <div className="tutor-head">
              <span>Kimi 私教 · 围绕当前卡片</span>
              <button
                type="button"
                className="icon-btn"
                aria-label="关闭 Kimi 面板"
                onClick={() => setTutorOpen(false)}
              >
                <X size={15} />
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
                    卡壳处直接发问，或用自己的话复述一遍让我检查理解：
                  </div>
                  <button
                    type="button"
                    className="quick-chip"
                    disabled={tutorLoading}
                    onClick={() => openTutorAndAsk('explain')}
                  >
                    用直白因果讲透这张卡的核心机制
                  </button>
                  <button
                    type="button"
                    className="quick-chip"
                    disabled={tutorLoading}
                    onClick={() => openTutorAndAsk('rephrase')}
                  >
                    出个具体场景，考考我是不是真懂了
                  </button>
                  <input
                    className="input"
                    style={{ fontSize: 12.5, marginTop: 4 }}
                    placeholder="重构前可补一句你的项目/真实场景（可选，破除干扰）"
                    value={personalAnchor}
                    onChange={(e) => setPersonalAnchor(e.target.value)}
                  />
                  <button
                    type="button"
                    className="quick-chip"
                    disabled={tutorLoading}
                    onClick={() => openTutorAndAsk('rewrite')}
                  >
                    这张卡不好记，帮我诊断并重构（可结合上方场景）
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
                  placeholder="追问细节，或用自己的话复述一遍…"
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
