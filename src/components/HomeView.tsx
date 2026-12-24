import { useState } from 'react';
import { BarChart3, BookOpen, Download, FileUp, FolderOpen, Inbox, Play, Plus } from '../icons.js';
import { groupDecks } from '../deckLabel.js';
import { estimateMinutes, SESSION_SIZES, sessionCount, type SessionSize } from '../session.js';
import type { Lecture, WorkspaceOverview } from '../types.js';

interface HomeViewProps {
  overview: WorkspaceOverview;
  lectures: Lecture[];
  lastLectureFile: string | null;
  lastLecturePage: number | null;
  importingAnki: boolean;
  sessionSize: SessionSize;
  onChangeSessionSize: (size: SessionSize) => void;
  onStartReview: (deckId?: string, mode?: 'due' | 'leeches') => void;
  onOpenDeck: (deckId: string) => void;
  onImportAnki: () => void;
  onOpenLecture: (file?: string) => void;
  onPickLecture: () => void;
  onOpenQuickCapture: () => void;
  onOpenStats: () => void;
  onOpenIngest: () => void;
  onCreateDeck: (name: string) => Promise<void>;
  onOpenDecksFolder: () => void;
}

export function HomeView({
  overview,
  lectures,
  lastLectureFile,
  lastLecturePage,
  importingAnki,
  sessionSize,
  onChangeSessionSize,
  onStartReview,
  onOpenDeck,
  onImportAnki,
  onOpenLecture,
  onPickLecture,
  onOpenQuickCapture,
  onOpenStats,
  onOpenIngest,
  onCreateDeck,
  onOpenDecksFolder,
}: HomeViewProps) {
  const [newDeck, setNewDeck] = useState<string | null>(null);
  const { totalDue, reviewedToday, totalLeeches } = overview;
  const count = sessionCount(sessionSize, totalDue);
  const sizes = SESSION_SIZES.filter((n) => n < totalDue);
  const isEmpty = overview.totalCards === 0 && lectures.length === 0;
  const currentLecture =
    lectures.find((l) => l.file === lastLectureFile) ?? lectures[0] ?? null;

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
          <p className="today-sub">拖入 PDF、PPT、Word 或照片，边读边标重点、原地自测，只留没记住的卡片。</p>
          <div className="btn-row today-actions">
            <button type="button" className="squish-btn" onClick={onPickLecture}>
              <FileUp size={15} />
              打开讲义
            </button>
            <button type="button" className="btn" onClick={onOpenQuickCapture}>
              做一张卡
            </button>
            <button type="button" className="btn" disabled={importingAnki} onClick={onImportAnki}>
              <Download size={15} />
              {importingAnki ? '正在导入…' : '导入本机 Anki'}
            </button>
          </div>
        </section>
      ) : (
        <>
          <section className="home-lecture-strip" aria-label="讲义学习">
            <div className="home-lecture-meta">
              <span className="home-strip-eyebrow">
                <BookOpen size={14} />
                {currentLecture ? '继续学讲义' : '从讲义开始学'}
              </span>
              {currentLecture ? (
                <div className="home-lecture-title">
                  <strong>{currentLecture.title}</strong>
                  <span>
                    {lastLecturePage && lastLecturePage > 1
                      ? `上次读到第 ${lastLecturePage} 页`
                      : `共 ${lectures.length} 份讲义`}
                  </span>
                </div>
              ) : (
                <div className="home-lecture-title">
                  <strong>拖入或打开 PDF、PPT、Word、照片</strong>
                  <span>边读边划重点，在原页遮住考自己</span>
                </div>
              )}
            </div>
            <div className="btn-row">
              {currentLecture ? (
                <>
                  <button
                    type="button"
                    className={totalDue === 0 ? 'squish-btn' : 'btn'}
                    onClick={() => onOpenLecture(currentLecture.file)}
                  >
                    继续阅读
                  </button>
                  <button type="button" className="btn btn-ghost" onClick={onPickLecture}>
                    打开新讲义
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className={totalDue === 0 ? 'squish-btn' : 'btn'}
                  onClick={onPickLecture}
                >
                  打开讲义
                </button>
              )}
            </div>
          </section>

          {overview.totalCards === 0 ? (
            <section className="today">
              <h1 className="today-title">还没有需要复习的卡片</h1>
              <p className="today-sub">打开上面的讲义划出重点，或直接随手写一张卡。</p>
              <div className="btn-row today-actions">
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
                {reviewedToday > 0 ? '再刷' : '今日复习'} <span className="today-num">{count}</span> 张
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
        </>
      )}

      {totalLeeches > 0 && (
        <button type="button" className="leech-line" onClick={() => onStartReview(undefined, 'leeches')}>
          <span>有 {totalLeeches} 张总是记不住</span>
          <span className="leech-go">单独练</span>
        </button>
      )}

      {overview.totalCards > 0 && (
        <section>
          <div className="deck-head">
            <h2>卡组与卡片</h2>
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
                    title={`查看「${name}」里的全部卡片`}
                    onClick={() => onOpenDeck(d.deckId)}
                  >
                    <span className="deck-label">{name}</span>
                    {d.leechCount > 0 && <span className="deck-note danger">{d.leechCount} 张难记</span>}
                    {d.lockedCount > 0 && <span className="deck-note">{d.lockedCount} 张待解锁</span>}
                    <span className="deck-due">共 {d.total} 张</span>
                  </button>
                  {d.due > 0 ? (
                    <button
                      type="button"
                      className="btn btn-sm deck-review-btn"
                      title={`复习「${name}」到期的 ${d.due} 张`}
                      onClick={() => onStartReview(d.deckId, 'due')}
                    >
                      <Play size={12} />
                      复习 {d.due}
                    </button>
                  ) : (
                    <span className="deck-done-tag">已刷完</span>
                  )}
                </div>
              ))}
            </div>
          ))}
        </section>
      )}

      {!isEmpty && (
        <footer className="home-foot-links" aria-label="更多工具">
          <button type="button" className="btn btn-sm btn-ghost" onClick={onOpenStats}>
            <BarChart3 size={14} />
            学习统计
          </button>
          <button type="button" className="btn btn-sm btn-ghost" onClick={onOpenIngest}>
            <Inbox size={14} />
            {overview.hasKimiKey ? '收口审卡' : '图片与草稿'}
            {overview.pendingDrafts > 0 && ` (${overview.pendingDrafts})`}
          </button>
        </footer>
      )}
    </div>
  );
}
