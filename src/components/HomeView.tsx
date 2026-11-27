import { Download, FileUp, FolderOpen, Play, Plus } from 'lucide-react';
import type { DeckSummary, WorkspaceOverview } from '../types.js';

interface HomeViewProps {
  overview: WorkspaceOverview;
  importingAnki: boolean;
  onStartReview: (deckId?: string, mode?: 'due' | 'leeches') => void;
  onOpenDeck: (deckId: string) => void;
  onGoIngest: () => void;
  onImportAnki: () => void;
  onOpenQuickCapture: () => void;
  onOpenDecksFolder: () => void;
}

export function HomeView({
  overview,
  importingAnki,
  onStartReview,
  onOpenDeck,
  onGoIngest,
  onImportAnki,
  onOpenQuickCapture,
  onOpenDecksFolder,
}: HomeViewProps) {
  const estMinutes = Math.max(1, Math.round(overview.totalDue * 0.4));

  return (
    <div className="page-wrap">
      <header className="page-head">
        <div>
          <h1 className="page-title">今日复习</h1>
          <p className="page-sub">
            纯文本卡库与 FSRS-7 排期均在本地离线运行，外部 Agent 可直接编辑桌面 <code>decks/</code>。
          </p>
        </div>
        <div className="btn-row">
          <button type="button" className="btn" onClick={onOpenQuickCapture}>
            <Plus size={14} />
            快记一张 <span className="kbd">⌘N</span>
          </button>
          <button type="button" className="btn" onClick={onGoIngest}>
            <FileUp size={14} />
            导入 PDF / 笔记
          </button>
          <button
            type="button"
            className="btn"
            disabled={importingAnki}
            onClick={onImportAnki}
          >
            <Download size={14} />
            {importingAnki ? '正在导入…' : '导入本机 Anki'}
          </button>
        </div>
      </header>

      {overview.warnings.length > 0 && (
        <div className="notice" role="alert">
          <strong>发现 {overview.warnings.length} 处 Markdown 格式提醒（已跳过问题块）：</strong>
          <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
            {overview.warnings.slice(0, 5).map((w, i) => (
              <li key={i}>
                <code>
                  {w.filePath.split('/').slice(-1)[0]}:{w.line}
                </code>{' '}
                {w.message}
              </li>
            ))}
          </ul>
        </div>
      )}

      <section className="today-hero">
        <div>
          <div className="today-big">
            {overview.totalDue > 0 ? `${overview.totalDue} 张待复习` : '今日任务已清空'}
          </div>
          <div className="today-meta">
            共 {overview.totalCards} 张卡片 · 今日已刷 {overview.reviewedToday} 张
            {overview.totalDue > 0 ? ` · 预计约 ${estMinutes} 分钟` : ''}
            {overview.retentionRate !== null ? ` · 近期留存 ${overview.retentionRate}%` : ''}
          </div>
        </div>
        <div className="btn-row">
          {overview.totalLeeches > 0 && (
            <button
              type="button"
              className="btn btn-danger"
              onClick={() => onStartReview(undefined, 'leeches')}
            >
              专攻顽固卡 ({overview.totalLeeches})
            </button>
          )}
          <button
            type="button"
            className="squish-btn"
            disabled={overview.totalDue === 0}
            onClick={() => onStartReview(undefined, 'due')}
          >
            <Play size={14} />
            开始复习
          </button>
        </div>
      </section>

      <div className="section-bar">
        <span>本地 .md 卡组（{overview.decks.length}）</span>
        <button type="button" className="btn btn-sm" onClick={onOpenDecksFolder}>
          <FolderOpen size={13} />
          在访达中打开目录
        </button>
      </div>

      {overview.decks.length === 0 ? (
        <div className="panel empty-box">
          <FolderOpen size={24} />
          <h3>还没有卡组</h3>
          <p>点击上方导入你本机现有的 Anki 牌组，或按 ⌘N 随手记下第一张概念卡片。</p>
        </div>
      ) : (
        <div className="deck-list">
          {overview.decks.map((d: DeckSummary) => (
            <div key={d.deckId} className="deck-row">
              <div
                className="deck-main"
                role="button"
                tabIndex={0}
                onClick={() => onOpenDeck(d.deckId)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onOpenDeck(d.deckId);
                  }
                }}
              >
                <div className="deck-name">{d.deckName}</div>
                <div className="deck-path">{d.deckId}.md</div>
              </div>

              <span className="deck-total">{d.total} 张</span>

              <div className="btn-row">
                {d.leechCount > 0 && <span className="pill leech">顽固 {d.leechCount}</span>}
                {d.lockedCount > 0 && <span className="pill neutral">待解锁 {d.lockedCount}</span>}
                {d.due > 0 ? (
                  <span className="pill due">{d.due} 待复习</span>
                ) : (
                  <span className="pill neutral">已完成</span>
                )}
              </div>

              <div className="btn-row">
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => onOpenDeck(d.deckId)}>
                  查看
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={d.due === 0}
                  onClick={() => onStartReview(d.deckId, 'due')}
                >
                  复习
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
