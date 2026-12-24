import { useEffect, useState } from 'react';
import { Search, X } from '../icons.js';
import type { SearchHit } from '../types.js';
import { ipc } from '../ipc.js';

export function SearchSpotlight({
  open,
  onClose,
  onSelectCard,
}: {
  open: boolean;
  onClose: () => void;
  onSelectCard: (deckId: string, deckName: string, cardId: string) => void;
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
              输入关键词，直达匹配的卡片。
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
                  onSelectCard(h.deckId, h.deckName, h.cardId);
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
