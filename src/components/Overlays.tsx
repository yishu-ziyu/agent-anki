import { useEffect, useState, type ClipboardEvent } from 'react';
import { ImagePlus, Plus, Search, Volume2, X } from '../icons.js';
import type { DeckSummary, SearchHit } from '../types.js';
import { ipc } from '../ipc.js';

export function SearchSpotlight({
  open,
  onClose,
  onSelectDeck,
}: {
  open: boolean;
  onClose: () => void;
  onSelectDeck: (deckId: string, deckName: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setHits([]);
      return;
    }
    const timer = setTimeout(() => {
      if (!query.trim()) {
        setHits([]);
        return;
      }
      void ipc.searchCards(query).then(setHits).catch(() => {});
    }, 90);
    return () => clearTimeout(timer);
  }, [query, open]);

  if (!open) return null;

  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <div className="sheet-card" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="全局搜索">
        <div className="spotlight-input-row">
          <Search size={16} color="var(--muted-fg)" />
          <input
            className="spotlight-input"
            placeholder="搜索任意卡片问题、答案或提示…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            autoFocus
          />
          <button type="button" className="icon-btn" aria-label="关闭搜索" onClick={onClose}>
            <X size={15} />
          </button>
        </div>
        <div className="spotlight-results">
          {!query.trim() ? (
            <div style={{ padding: '18px 12px', fontSize: 13, color: 'var(--muted-fg)' }}>
              输入关键词，由本地 SQLite FTS5 引擎零延迟检索全部卡组。
            </div>
          ) : hits.length === 0 ? (
            <div style={{ padding: '18px 12px', fontSize: 13, color: 'var(--muted-fg)' }}>
              没有找到与「{query}」匹配的卡片。
            </div>
          ) : (
            hits.map((h) => (
              <button
                key={h.cardId}
                type="button"
                className="spotlight-hit"
                onClick={() => {
                  onSelectDeck(h.deckId, h.deckName);
                  onClose();
                }}
              >
                <span style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--fg)' }}>
                  {h.question}
                </span>
                <span style={{ fontSize: 12, color: 'var(--muted-fg)' }}>
                  {h.deckName} · {h.answerSnippet}
                </span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

export function QuickCaptureSheet({
  open,
  initialDeck,
  decks,
  onClose,
  onCreated,
  onToast,
}: {
  open: boolean;
  initialDeck: string;
  decks: DeckSummary[];
  onClose: () => void;
  onCreated: () => Promise<unknown>;
  onToast: (msg: string, isErr?: boolean) => void;
}) {
  const [deckId, setDeckId] = useState(initialDeck);
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState('');
  const [hint, setHint] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open) setDeckId(initialDeck);
  }, [open, initialDeck]);

  if (!open) return null;

  const submit = async () => {
    if (!question.trim() || !answer.trim() || saving) return;
    setSaving(true);
    try {
      const target = deckId.trim() || 'inbox';
      await ipc.addCard({
        deckId: target,
        deckTitle: target,
        question: question.trim(),
        answer: answer.trim(),
        hint: hint.trim() || undefined,
      });
      setQuestion('');
      setAnswer('');
      setHint('');
      await onCreated();
      onToast(`已存进 ${decks.find((d) => d.deckId === target)?.deckName ?? target}`);
      onClose();
    } catch (err) {
      onToast(String(err), true);
    } finally {
      setSaving(false);
    }
  };

  const handlePasteImage = async (
    e: ClipboardEvent<HTMLTextAreaElement>,
    setter: (fn: (prev: string) => string) => void
  ) => {
    const imgItem = Array.from(e.clipboardData.items).find((it) => it.type.startsWith('image/'));
    if (!imgItem) return;
    e.preventDefault();
    const file = imgItem.getAsFile();
    if (!file) return;
    try {
      const stored = await ipc.storeImageBytes(file);
      setter((prev) => `${prev}${prev.endsWith('\n') || !prev ? '' : '\n'}![截图](${stored.uri})\n`);
      onToast('已粘贴截图并存入本地媒体库');
    } catch (err) {
      onToast(String(err), true);
    }
  };

  const handlePickImageInto = async (setter: (fn: (prev: string) => string) => void) => {
    try {
      const stored = await ipc.pickAndStoreImage();
      if (!stored) return;
      setter((prev) => `${prev}${prev.endsWith('\n') || !prev ? '' : '\n'}![配图](${stored.uri})\n`);
      onToast('已插入本地图片引用');
    } catch (err) {
      onToast(String(err), true);
    }
  };

  const handlePickAudioInto = async (setter: (fn: (prev: string) => string) => void) => {
    try {
      const stored = await ipc.pickAndStoreAudio();
      if (!stored) return;
      setter((prev) => `${prev}${prev.endsWith('\n') || !prev ? '' : '\n'}[音频: ${stored.fileName}]\n`);
      onToast('已插入本地音频引用');
    } catch (err) {
      onToast(String(err), true);
    }
  };

  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <div className="sheet-card" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="写一问一答">
        <div className="tutor-head">
          <span>写一问一答（可以 ⌘V 贴截图，也能放音频和 LaTeX 公式）</span>
          <button type="button" className="icon-btn" aria-label="关闭" onClick={onClose}>
            <X size={15} />
          </button>
        </div>
        <div style={{ padding: '16px 18px 18px' }}>
          <div className="field">
            <label>存入卡组</label>
            <input
              className="input"
              list="qc-decks"
              value={deckId}
              onChange={(e) => setDeckId(e.target.value)}
              placeholder="inbox 或已有卡组名"
            />
            <datalist id="qc-decks">
              {decks.map((d) => (
                <option key={d.deckId} value={d.deckId}>
                  {d.deckName}
                </option>
              ))}
            </datalist>
          </div>
          <div className="field">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <label>问题</label>
              <div className="btn-row">
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => void handlePickAudioInto(setQuestion)}
                >
                  <Volume2 size={13} /> 插入音频
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => void handlePickImageInto(setQuestion)}
                >
                  <ImagePlus size={13} /> 插入图片
                </button>
              </div>
            </div>
            <textarea
              className="textarea"
              style={{ minHeight: 68 }}
              placeholder="刚学到的核心问题（支持 ⌘V 粘贴截图与 $...$ 公式）…"
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              onPaste={(e) => void handlePasteImage(e, setQuestion)}
              autoFocus
            />
          </div>
          <div className="field">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <label>答案</label>
              <div className="btn-row">
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => void handlePickAudioInto(setAnswer)}
                >
                  <Volume2 size={13} /> 插入音频
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => void handlePickImageInto(setAnswer)}
                >
                  <ImagePlus size={13} /> 插入图片
                </button>
              </div>
            </div>
            <textarea
              className="textarea"
              style={{ minHeight: 74 }}
              placeholder="用 1 到 3 句大白话写清本质（支持 ⌘V 贴图）…"
              value={answer}
              onChange={(e) => setAnswer(e.target.value)}
              onPaste={(e) => void handlePasteImage(e, setAnswer)}
            />
          </div>
          <div className="field">
            <label>记忆提示（可选）</label>
            <input
              className="input"
              placeholder="一句话口诀或类比"
              value={hint}
              onChange={(e) => setHint(e.target.value)}
            />
          </div>
          <div className="btn-row" style={{ justifyContent: 'flex-end' }}>
            <button type="button" className="btn" onClick={onClose}>
              取消
            </button>
            <button
              type="button"
              className="squish-btn"
              disabled={saving || !question.trim() || !answer.trim()}
              onClick={submit}
            >
              <Plus size={14} />
              {saving ? '正在写入…' : '写入 .md'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
