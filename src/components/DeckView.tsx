import { useEffect, useState } from 'react';
import { FileCode2, Play, Plus, RefreshCw, Save, Trash2 } from '../icons.js';
import type { CardWithState } from '../types.js';
import { ipc } from '../ipc.js';
import { MarkdownText } from './MarkdownText.js';

interface DeckViewProps {
  deckId: string;
  deckName: string;
  refreshToken: number;
  onStartReview: (deckId: string) => void;
  onDataChanged: () => Promise<unknown>;
  onToast: (msg: string, isErr?: boolean) => void;
}

export function DeckView({
  deckId,
  deckName,
  refreshToken,
  onStartReview,
  onDataChanged,
  onToast,
}: DeckViewProps) {
  const [tab, setTab] = useState<'cards' | 'markdown'>('cards');
  const [cards, setCards] = useState<CardWithState[]>([]);
  const [rawContent, setRawContent] = useState('');
  const [rawHash, setRawHash] = useState('');
  const [filePath, setFilePath] = useState('');
  const [savingRaw, setSavingRaw] = useState(false);

  const [adding, setAdding] = useState(false);
  const [newQ, setNewQ] = useState('');
  const [newA, setNewA] = useState('');
  const [newHint, setNewHint] = useState('');

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editQ, setEditQ] = useState('');
  const [editA, setEditA] = useState('');
  const [editHint, setEditHint] = useState('');

  const loadDeck = async () => {
    const [list, raw] = await Promise.all([ipc.getCards(deckId, 'all'), ipc.getDeckRaw(deckId)]);
    setCards(list);
    setRawContent(raw.content);
    setRawHash(raw.contentHash);
    setFilePath(raw.filePath);
  };

  useEffect(() => {
    void loadDeck();
  }, [deckId, refreshToken]);

  const dueCount = cards.filter((c) => c.isDue).length;

  const handleAddCard = async () => {
    if (!newQ.trim() || !newA.trim()) return;
    try {
      await ipc.addCard({
        deckId,
        deckTitle: deckName,
        question: newQ.trim(),
        answer: newA.trim(),
        hint: newHint.trim() || undefined,
      });
      setNewQ('');
      setNewA('');
      setNewHint('');
      setAdding(false);
      await loadDeck();
      await onDataChanged();
      onToast('已追加到卡组 .md 文件');
    } catch (err) {
      onToast(String(err), true);
    }
  };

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
      onToast('卡片已更新，FSRS 排期保持不变');
    } catch (err) {
      onToast(String(err), true);
    }
  };

  const handleDelete = async (cardId: string) => {
    try {
      await ipc.deleteCard(cardId);
      await loadDeck();
      await onDataChanged();
      onToast('已从 .md 中移除该卡片');
    } catch (err) {
      onToast(String(err), true);
    }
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
          : `已原子保存并索引 ${res.cardsCount} 张卡片`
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
            <code>{filePath || `${deckId}.md`}</code> · 共 {cards.length} 张 · {dueCount} 待复习
          </p>
        </div>
        <div className="btn-row">
          <div className="seg-tabs">
            <button
              type="button"
              className={`seg-tab${tab === 'cards' ? ' active' : ''}`}
              onClick={() => setTab('cards')}
            >
              卡片列表
            </button>
            <button
              type="button"
              className={`seg-tab${tab === 'markdown' ? ' active' : ''}`}
              onClick={() => setTab('markdown')}
            >
              <FileCode2 size={13} style={{ verticalAlign: -2, marginRight: 4 }} />
              Markdown 原文
            </button>
          </div>
          <button type="button" className="btn" onClick={() => setAdding((a) => !a)}>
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

      {adding && (
        <div className="panel">
          <div className="field">
            <label>问题 (Q)</label>
            <textarea
              className="textarea"
              style={{ minHeight: 70 }}
              placeholder="输入单一清晰考点的问题…"
              value={newQ}
              onChange={(e) => setNewQ(e.target.value)}
            />
          </div>
          <div className="field">
            <label>答案 (A)</label>
            <textarea
              className="textarea"
              style={{ minHeight: 80 }}
              placeholder="用 1 到 3 句大白话写清本质…"
              value={newA}
              onChange={(e) => setNewA(e.target.value)}
            />
          </div>
          <div className="field">
            <label>记忆提示（可选）</label>
            <input
              className="input"
              placeholder="类比、区分点或口诀"
              value={newHint}
              onChange={(e) => setNewHint(e.target.value)}
            />
          </div>
          <div className="btn-row">
            <button type="button" className="squish-btn" onClick={handleAddCard}>
              写入本地 .md
            </button>
            <button type="button" className="btn" onClick={() => setAdding(false)}>
              取消
            </button>
          </div>
        </div>
      )}

      {tab === 'markdown' ? (
        <div className="panel">
          <div className="field">
            <label>直接编辑本地 Markdown 文件</label>
            <span className="field-help">
              保存带原文哈希校验，若外部 Agent 刚刚改过文件会自动拦截冲突。新增卡片只写 Q:/A: 即可，保存时自动补固定编号。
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
              从磁盘重新加载
            </button>
          </div>
        </div>
      ) : cards.length === 0 ? (
        <div className="panel empty-box">
          <h3>这个卡组还是空的</h3>
          <p>点右上角新增卡片，或去「收口审卡」从 PDF 和笔记里提炼卡片放进来。</p>
        </div>
      ) : (
        <div className="card-stack">
          {cards.map((c) => {
            const isEditing = editingId === c.id;
            return (
              <div key={c.id} className="card-row selectable">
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
                          aria-label="删除卡片"
                          onClick={() => handleDelete(c.id)}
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
                      {c.source && <span>来源：{c.source}</span>}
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
