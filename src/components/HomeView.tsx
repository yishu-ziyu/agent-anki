import { useState } from 'react';
import { Download, Edit, FolderOpen, Plus } from '../icons.js';
import { groupDecks } from '../deckLabel.js';
import { estimateMinutes, SESSION_SIZES, sessionCount, type SessionSize } from '../session.js';
import type { WorkspaceOverview } from '../types.js';

interface HomeViewProps {
  overview: WorkspaceOverview;
  importingAnki: boolean;
  sessionSize: SessionSize;
  onChangeSessionSize: (size: SessionSize) => void;
  onStartReview: (deckId?: string, mode?: 'due' | 'leeches') => void;
  onOpenDeck: (deckId: string) => void;
  onImportAnki: () => void;
  onLecture: () => void;
  onOpenQuickCapture: () => void;
  onCreateDeck: (name: string) => Promise<void>;
  onOpenDecksFolder: () => void;
}

export function HomeView({
  overview,
  importingAnki,
  sessionSize,
  onChangeSessionSize,
  onStartReview,
  onOpenDeck,
  onImportAnki,
  onLecture,
  onOpenQuickCapture,
  onCreateDeck,
  onOpenDecksFolder,
}: HomeViewProps) {
  const [newDeck, setNewDeck] = useState<string | null>(null);
  const { totalDue, reviewedToday, totalLeeches } = overview;
  const count = sessionCount(sessionSize, totalDue);
  const sizes = SESSION_SIZES.filter((n) => n < totalDue);
  const isEmpty = overview.totalCards === 0;

  return (
    <div className="page-wrap home">
      {overview.warnings.length > 0 && (
        <details className="notice">
          <summary>有 {overview.warnings.length} 处卡片格式需要检查，已先跳过</summary>
          <ul>
            {overview.warnings.slice(0, 5).map((w, i) => (
              <li key={i}>
                {w.filePath.split('/').slice(-1)[0]} 第 {w.line} 行：{w.message}
              </li>
            ))}
          </ul>
        </details>
      )}

      {isEmpty ? (
        <section className="today">
          <h1 className="today-title">从一份讲义开始</h1>
          <p className="today-sub">拖入 PDF、PPT、Word 或照片，划出想记的内容，就能做成卡片。</p>
          <div className="btn-row today-actions">
            <button type="button" className="squish-btn" onClick={onLecture}>打开讲义</button>
            <button type="button" className="btn" disabled={importingAnki} onClick={onImportAnki}>
              <Download size={15} />
              {importingAnki ? '正在导入…' : '导入本机 Anki'}
            </button>
            <button type="button" className="btn" onClick={onOpenQuickCapture}>
              做一张卡
            </button>
          </div>
        </section>
      ) : totalDue === 0 ? (
        <section className="today">
          <h1 className="today-title">今天刷完了</h1>
          <p className="today-sub">
            {reviewedToday > 0 ? `一共刷了 ${reviewedToday} 张，明天见。` : '今天没有到期的卡片。'}
          </p>
          <div className="btn-row today-actions">
            <button type="button" className="btn" onClick={onOpenQuickCapture}>
              做一张卡
            </button>
          </div>
        </section>
      ) : (
        <section className="today">
          <h1 className="today-title">
            {reviewedToday > 0 ? '再刷' : '今天先刷'} <span className="today-num">{count}</span> 张
          </h1>
          <p className="today-sub">
            {reviewedToday > 0 && `今天已经刷了 ${reviewedToday} 张，`}
            {reviewedToday > 0 ? '这组' : ''}大约 {estimateMinutes(count)} 分钟，刷完就能停。
          </p>

          <div className="today-actions">
            <button type="button" className="squish-btn today-start" onClick={() => onStartReview(undefined, 'due')}>
              开始复习
            </button>
            {sizes.length > 0 && (
              <div className="size-row" role="group" aria-label="这次刷几张">
                {sizes.map((n) => (
                  <button
                    key={n}
                    type="button"
                    className="size-opt"
                    aria-pressed={count === n}
                    onClick={() => onChangeSessionSize(n)}
                  >
                    {n} 张
                  </button>
                ))}
                <button
                  type="button"
                  className="size-opt"
                  aria-pressed={count === totalDue}
                  onClick={() => onChangeSessionSize(null)}
                >
                  全部 {totalDue} 张
                </button>
              </div>
            )}
          </div>
        </section>
      )}

      {totalLeeches > 0 && (
        <button type="button" className="leech-line" onClick={() => onStartReview(undefined, 'leeches')}>
          <span>有 {totalLeeches} 张总是记不住</span>
          <span className="leech-go">单独练</span>
        </button>
      )}

      {!isEmpty && (
        <section>
          <div className="deck-head">
            <h2>{totalDue > 0 ? '只刷一组' : '卡组'}</h2>
            <div className="deck-tools">
              <button
                type="button"
                className="icon-btn"
                title="在访达中打开卡片文件夹"
                aria-label="在访达中打开卡片文件夹"
                onClick={onOpenDecksFolder}
              >
                <FolderOpen size={16} />
              </button>
              <button
                type="button"
                className="icon-btn"
                title="新建卡组"
                aria-label="新建卡组"
                aria-expanded={newDeck !== null}
                onClick={() => setNewDeck((v) => (v === null ? '' : null))}
              >
                <Plus size={16} />
              </button>
            </div>
          </div>

          {newDeck !== null && (
            <form
              className="deck-new"
              onSubmit={(e) => {
                e.preventDefault();
                void onCreateDeck(newDeck);
              }}
            >
              <input
                className="input"
                aria-label="新卡组的名字"
                placeholder="给新卡组起个名字，按回车创建"
                value={newDeck}
                autoFocus
                onChange={(e) => setNewDeck(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') setNewDeck(null);
                }}
              />
            </form>
          )}

          {groupDecks(overview.decks).map(({ group, decks }) => (
            <div key={group ?? ''} className="deck-group">
              {group && <h3>{group}</h3>}
              {decks.map(({ deck: d, name }) => (
                <div key={d.deckId} className="deck-line">
                  <button
                    type="button"
                    className="deck-start"
                    title={d.due > 0 ? `刷 ${sessionCount(sessionSize, d.due)} 张` : '查看卡片'}
                    onClick={() => (d.due > 0 ? onStartReview(d.deckId, 'due') : onOpenDeck(d.deckId))}
                  >
                    <span className="deck-label">{name}</span>
                    {d.leechCount > 0 && <span className="deck-note danger">{d.leechCount} 张难记</span>}
                    {d.lockedCount > 0 && <span className="deck-note">{d.lockedCount} 张待解锁</span>}
                    <span className="deck-due">{d.due > 0 ? `${d.due} 张` : totalDue > 0 ? '刷完了' : ''}</span>
                  </button>
                  <button
                    type="button"
                    className="icon-btn deck-edit"
                    title="查看和编辑卡片"
                    aria-label={`查看和编辑${name}的卡片`}
                    onClick={() => onOpenDeck(d.deckId)}
                  >
                    <Edit size={16} />
                  </button>
                </div>
              ))}
            </div>
          ))}
        </section>
      )}
    </div>
  );
}
