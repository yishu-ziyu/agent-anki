import { useEffect, useRef, useState } from 'react';
import { ArrowUpRight, FileCode2, Play, Plus, RefreshCw, Save, Trash2 } from '../icons.js';
import type { CardWithState } from '../types.js';
import { ipc } from '../ipc.js';
import { MarkdownText } from './MarkdownText.js';

interface DeckViewProps {
  deckId: string;
  deckName: string;
  highlightCardId?: string;
  refreshToken: number;
  onStartReview: (deckId: string) => void;
  onAddCard: (deckId: string) => void;
  onOpenLecturePage: (file: string, page: number, cardId: string, quote?: string) => void;
  onDeleteCard: (cardId: string, onRestored?: () => void) => Promise<void>;
  onDataChanged: () => Promise<unknown>;
  onToast: (msg: string, isErr?: boolean) => void;
}

export function DeckView({
  deckId,
  deckName,
  highlightCardId,
  refreshToken,
  onStartReview,
  onAddCard,
  onOpenLecturePage,
  onDeleteCard,
  onDataChanged,
  onToast,
}: DeckViewProps) {
  const [showRaw, setShowRaw] = useState(false);
  const [cards, setCards] = useState<CardWithState[]>([]);
  const [rawContent, setRawContent] = useState('');
  const [rawHash, setRawHash] = useState('');
  const [savingRaw, setSavingRaw] = useState(false);
  const [focusedId, setFocusedId] = useState<string | null>(highlightCardId ?? null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editQ, setEditQ] = useState('');
  const [editA, setEditA] = useState('');
  const [editHint, setEditHint] = useState('');
  const scrolledRef = useRef<string | null>(null);

  const loadDeck = async () => {
    const [list, raw] = await Promise.all([ipc.getCards(deckId, 'all'), ipc.getDeckRaw(deckId)]);
    setCards(list);
    setRawContent(raw.content);
    setRawHash(raw.contentHash);
  };

  useEffect(() => {
    void loadDeck();
  }, [deckId, refreshToken]);

  useEffect(() => {
    setFocusedId(highlightCardId ?? null);
    scrolledRef.current = null;
  }, [highlightCardId, deckId]);

  useEffect(() => {
    if (!focusedId || showRaw || scrolledRef.current === focusedId) return;
    const el = document.querySelector<HTMLElement>(`[data-card-id="${CSS.escape(focusedId)}"]`);
    if (!el) return;
    scrolledRef.current = focusedId;
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [focusedId, cards, showRaw]);

  const dueCount = cards.filter((c) => c.isDue).length;

  const handleSaveEdit = async (cardId: string) => {
    try {
      await ipc.updateCard(cardId, {
        question: editQ.trim(),
        answer: editA.trim(),
        hint: editHint.trim(),
      });
      setEditingId(null);
      await loadDeck();
      await onDataChanged();
      onToast('卡片已更新，复习进度不变');
    } catch (err) {
      onToast(String(err), true);
    }
  };

  const handleDelete = async (cardId: string) => {
    await onDeleteCard(cardId, () => {
      void loadDeck();
    });
    await loadDeck();
  };

  const handleSaveRaw = async () => {
    setSavingRaw(true);
    try {
      const res = await ipc.saveDeckRaw(deckId, rawContent, rawHash);
      await loadDeck();
      await onDataChanged();
      onToast(
        res.warnings.length > 0
          ? `已保存（${res.cardsCount} 张卡，有 ${res.warnings.length} 条格式提醒）`
          : `已保存并更新 ${res.cardsCount} 张卡片`
      );
    } catch (err) {
      onToast(String(err), true);
    } finally {
      setSavingRaw(false);
    }
  };

  return (
    <div className="page-wrap">
      <header className="page-head">
        <div>
          <h1 className="page-title">{deckName}</h1>
          <p className="page-sub">
            共 {cards.length} 张卡片 · {dueCount} 张待复习
          </p>
        </div>
        <div className="btn-row">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => setShowRaw((v) => !v)}
          >
            <FileCode2 size={14} />
            {showRaw ? '返回卡片列表' : '查看原文'}
          </button>
          <button type="button" className="btn" onClick={() => onAddCard(deckId)}>
            <Plus size={14} />
            新增卡片
          </button>
          <button
            type="button"
            className="squish-btn"
            disabled={dueCount === 0}
            onClick={() => onStartReview(deckId)}
          >
            <Play size={14} />
            复习本组 ({dueCount})
          </button>
        </div>
      </header>

      {showRaw ? (
        <div className="panel">
          <div className="field">
            <label>直接编辑本地 Markdown 文件</label>
            <span className="field-help">
              保存带冲突校验。新增卡片只写 Q:/A: 即可，保存时自动补固定编号。
            </span>
            <textarea
              className="textarea mono"
              value={rawContent}
              onChange={(e) => setRawContent(e.target.value)}
            />
          </div>
          <div className="btn-row">
            <button
              type="button"
              className="squish-btn"
              disabled={savingRaw}
              onClick={handleSaveRaw}
            >
              <Save size={14} />
              {savingRaw ? '正在保存…' : '保存原文并同步'}
            </button>
            <button type="button" className="btn" onClick={() => void loadDeck()}>
              <RefreshCw size={14} />
              重新加载
            </button>
          </div>
        </div>
      ) : cards.length === 0 ? (
        <div className="panel empty-box">
          <h3>这个卡组还是空的</h3>
          <p>点右上角「新增卡片」直接写一张，或去讲义里划出考点。</p>
        </div>
      ) : (
        <div className="card-stack">
          {cards.map((c) => {
            const isEditing = editingId === c.id;
            const isHighlighted = focusedId === c.id;
            const lectureFile = c.meta?.lecture;
            const lecturePage = c.meta?.page;
            return (
              <div
                key={c.id}
                data-card-id={c.id}
                className={`card-row selectable${isHighlighted ? ' highlighted' : ''}`}
              >
                {isEditing ? (
                  <>
                    <div className="field">
                      <label>问题</label>
                      <textarea
                        className="textarea"
                        style={{ minHeight: 62 }}
                        value={editQ}
                        onChange={(e) => setEditQ(e.target.value)}
                      />
                    </div>
                    <div className="field">
                      <label>答案</label>
                      <textarea
                        className="textarea"
                        style={{ minHeight: 70 }}
                        value={editA}
                        onChange={(e) => setEditA(e.target.value)}
                      />
                    </div>
                    <div className="field">
                      <label>记忆提示</label>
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
                        onClick={() => handleSaveEdit(c.id)}
                      >
                        保存修改（保留进度）
                      </button>
                      <button type="button" className="btn btn-sm" onClick={() => setEditingId(null)}>
                        取消
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="card-row-head">
                      <MarkdownText text={c.question} className="deck-name" />
                      <div className="btn-row">
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => {
                            setEditingId(c.id);
                            setEditQ(c.question);
                            setEditA(c.answer);
                            setEditHint(c.hint ?? '');
                          }}
                        >
                          编辑
                        </button>
                        <button
                          type="button"
                          className="icon-btn"
                          title="删除卡片（可撤销）"
                          aria-label="删除卡片"
                          onClick={() => void handleDelete(c.id)}
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </div>
                    <MarkdownText text={c.answer} className="page-sub" />
                    <div className="btn-row" style={{ fontSize: 12, color: 'var(--muted-fg)' }}>
                      {c.isDue ? (
                        <span className="pill due">今日待复习</span>
                      ) : (
                        <span className="pill">已排期</span>
                      )}
                      {c.isLeech && <span className="pill leech">遗忘 {c.fsrs.lapses} 次</span>}
                      {c.lockedBy.length > 0 && <span className="pill warn">待前置卡掌握</span>}
                      {c.hint && <span>提示：{c.hint}</span>}
                      {lectureFile && lecturePage ? (
                        <button
                          type="button"
                          className="source-link"
                          onClick={() => onOpenLecturePage(lectureFile, lecturePage, c.id, c.meta?.quote)}
                        >
                          {c.source ?? `讲义第 ${lecturePage} 页`}
                          <ArrowUpRight size={12} />
                        </button>
                      ) : (
                        c.source && <span>来源：{c.source}</span>
                      )}
                    </div>
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
