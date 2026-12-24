import { useCallback, useEffect, useState } from 'react';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { listen } from '@tauri-apps/api/event';
import {
  AlertCircle,
  BarChart3,
  BookOpen,
  Cards,
  Download,
  Inbox,
  Plus,
  Search,
  Settings,
  SidebarIcon,
} from './icons.js';
import { loadSessionSize, saveSessionSize, sessionCount, type SessionSize } from './session.js';
import type { CardWithState, WorkspaceOverview } from './types.js';
import { ipc } from './ipc.js';
import { HomeView } from './components/HomeView.js';
import { MakeView } from './components/MakeView.js';
import { ReviewView } from './components/ReviewView.js';
import { DeckView } from './components/DeckView.js';
import { IngestView } from './components/IngestView.js';
import { LectureView } from './components/LectureView.js';
import { StatsView } from './components/StatsView.js';
import {
  SettingsView,
  applyAppearance,
  type AccentName,
  type CjkFontName,
  type ThemeMode,
} from './components/SettingsView.js';
import { QuickCaptureSheet, SearchSpotlight } from './components/Overlays.js';

type ReviewRoute = {
  kind: 'review';
  cards: CardWithState[];
  deckId?: string;
  mode: 'due' | 'leeches';
  back?: RouteState;
};

type RouteState =
  | { kind: 'home' }
  /** `paused` is the review the user stepped out of to make a card. */
  | { kind: 'make'; paused?: ReviewRoute }
  | { kind: 'stats' }
  | ReviewRoute
  | { kind: 'lecture' }
  | { kind: 'deck'; deckId: string; deckName: string }
  | { kind: 'ingest' }
  | { kind: 'settings' };

export default function App() {
  const [overview, setOverview] = useState<WorkspaceOverview | null>(null);
  const [passFailMode, setPassFailMode] = useState(true);
  const [route, setRoute] = useState<RouteState>({ kind: 'home' });
  const [importingAnki, setImportingAnki] = useState(false);
  const [toast, setToast] = useState<{ msg: string; isErr?: boolean } | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [captureOpen, setCaptureOpen] = useState(false);
  const [captureDeck, setCaptureDeck] = useState('inbox');
  const [refreshToken, setRefreshToken] = useState(0);
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem('aa:sidebar') === '1');
  // Reviewing starts with the rail folded so only the card is in sight.
  const [reviewRailOpen, setReviewRailOpen] = useState(false);
  const [sessionSize, setSessionSize] = useState<SessionSize>(loadSessionSize);
  const [themeMode, setThemeMode] = useState<ThemeMode>(
    () => (localStorage.getItem('aa:theme') as ThemeMode) || 'system'
  );
  const [accent, setAccent] = useState<AccentName>(
    () => (localStorage.getItem('aa:accent') as AccentName) || 'graphite'
  );
  const [cjkFont, setCjkFont] = useState<CjkFontName>(
    () => (localStorage.getItem('aa:cjkfont') as CjkFontName) || 'songti'
  );

  useEffect(() => {
    applyAppearance(themeMode, accent, cjkFont);
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onSys = () => {
      if (themeMode === 'system') applyAppearance('system', accent, cjkFont);
    };
    mq.addEventListener('change', onSys);
    return () => mq.removeEventListener('change', onSys);
  }, [themeMode, accent, cjkFont]);

  const inReview = route.kind === 'review';
  // Stays mounted while a card is being made, so the queue and the open card are still there afterwards.
  const review = route.kind === 'review' ? route : route.kind === 'make' ? route.paused : undefined;
  const railCollapsed = inReview ? !reviewRailOpen : collapsed;

  const openMake = useCallback(() => {
    setRoute((r) => (r.kind === 'make' ? r : { kind: 'make', paused: r.kind === 'review' ? r : undefined }));
  }, []);

  const toggleSidebar = () => {
    if (inReview) {
      setReviewRailOpen((v) => !v);
      return;
    }
    setCollapsed((prev) => {
      const next = !prev;
      localStorage.setItem('aa:sidebar', next ? '1' : '0');
      return next;
    });
  };

  const showToast = useCallback((msg: string, isErr = false) => {
    setToast({ msg, isErr });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3400);
    return () => clearTimeout(t);
  }, [toast]);

  const refresh = useCallback(async () => {
    const [ov, settings] = await Promise.all([ipc.getOverview(), ipc.getSettings()]);
    setOverview(ov);
    setPassFailMode(settings.passFailMode);
    setRefreshToken((n) => n + 1);
    return ov;
  }, []);

  useEffect(() => {
    void refresh().catch((err) => showToast(String(err), true));
  }, [refresh, showToast]);

  useEffect(() => {
    let unlistenDecks: (() => void) | undefined;
    let unlistenCapture: (() => void) | undefined;

    void listen('decks-changed', () => {
      void refresh();
    }).then((fn) => {
      unlistenDecks = fn;
    });

    void listen('quick-capture', () => {
      openMake();
    }).then((fn) => {
      unlistenCapture = fn;
    });

    return () => {
      unlistenDecks?.();
      unlistenCapture?.();
    };
  }, [refresh, openMake]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && (e.key === 'k' || e.key === 'K')) {
        e.preventDefault();
        setSearchOpen((v) => !v);
      } else if ((e.metaKey || e.ctrlKey) && (e.key === 'n' || e.key === 'N')) {
        e.preventDefault();
        openMake();
      } else if ((e.metaKey || e.ctrlKey) && e.key === '\\') {
        e.preventDefault();
        toggleSidebar();
      } else if (e.key === 'Escape') {
        setSearchOpen(false);
        setCaptureOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [inReview, openMake]);

  const changeSessionSize = (size: SessionSize) => {
    setSessionSize(size);
    saveSessionSize(size);
  };

  const openLecture = useCallback(async (path?: string) => {
    try {
      const lecture = await (path ? ipc.importLecture(path) : ipc.pickLecture());
      if (!lecture) return;
      localStorage.setItem('aa:lecture', lecture.file);
      setRoute({ kind: 'lecture' });
    } catch (err) {
      showToast(String(err), true);
    }
  }, [showToast]);

  useEffect(() => {
    if (route.kind !== 'home' || overview?.totalCards !== 0) return;
    const stop = getCurrentWebview().onDragDropEvent(({ payload }) => {
      if (payload.type === 'drop' && payload.paths[0]) void openLecture(payload.paths[0]);
    });
    return () => void stop.then((off) => off());
  }, [route.kind, overview?.totalCards, openLecture]);

  const startReview = async (
    deckId?: string,
    mode: 'due' | 'leeches' = 'due',
    size: SessionSize = mode === 'due' ? sessionSize : null,
    back?: RouteState,
    file?: string
  ) => {
    try {
      const found = (await ipc.getCards(deckId, mode)).filter((c) => !file || c.meta?.lecture === file);
      const cards = found.slice(0, sessionCount(size, found.length));
      if (cards.length === 0) {
        showToast(mode === 'leeches' ? '目前没有顽固错卡' : '目前没有到期卡片');
        return;
      }
      setReviewRailOpen(false);
      setRoute({ kind: 'review', cards, deckId, mode, back });
    } catch (err) {
      showToast(String(err), true);
    }
  };

  const handleImportAnki = async (customPath?: string) => {
    if (importingAnki) return;
    setImportingAnki(true);
    try {
      const res = await ipc.importAnki(customPath);
      await refresh();
      showToast(
        `导入完成：新增 ${res.imported} 张（跳过重复 ${res.skippedDuplicates} 张，保留 ${res.fsrsPreserved} 张 FSRS 进度）`
      );
    } catch (err) {
      showToast(String(err), true);
    } finally {
      setImportingAnki(false);
    }
  };

  const handleCreateDeck = async (name: string) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    try {
      const created = await ipc.createDeck(trimmed, trimmed);
      await refresh();
      setRoute({ kind: 'deck', deckId: created.deckId, deckName: trimmed });
      showToast(`已新建卡组 ${created.deckId}.md`);
    } catch (err) {
      showToast(String(err), true);
    }
  };

  const toggleCjkFont = () => {
    setCjkFont((prev) => {
      const next: CjkFontName = prev === 'songti' ? 'wenkai' : 'songti';
      localStorage.setItem('aa:cjkfont', next);
      showToast(next === 'songti' ? '已切换为 ChillDIN + 宋体-简' : '已切换为 ChillDIN + 霞鹜文楷');
      return next;
    });
  };

  if (!overview) {
    return (
      <div className="app-frame">
        <aside className="sidebar" />
        <main className="surface-pane empty-box" style={{ justifyContent: 'center' }}>
          <span className="text-shimmer">正在加载本地卡库…</span>
        </main>
      </div>
    );
  }

  return (
    <div className={`app-frame${railCollapsed ? ' collapsed' : ''}`}>
      <aside className="sidebar" aria-label="主导航">
        <div className="sidebar-top" data-tauri-drag-region>
          <button
            type="button"
            className="collapse-btn"
            aria-label={railCollapsed ? '展开侧栏' : '收起侧栏'}
            title="收起/展开侧栏 (⌘\)"
            onClick={toggleSidebar}
          >
            <SidebarIcon size={17} />
          </button>
        </div>

        <div className="sidebar-scroll">
          <nav className="rail-section">
            <button
              type="button"
              className={`rail-row${route.kind === 'make' ? ' active' : ''}`}
              title="做一张卡 (⌘N / ⌘⇧K)"
              onClick={openMake}
            >
              <Plus size={16} />
              <span className="rail-row-label hide-collapsed">做一张卡</span>
              <span className="kbd hide-collapsed">⌘N</span>
            </button>

            <button
              type="button"
              className="rail-row"
              title="搜索全部卡片 (⌘K)"
              onClick={() => setSearchOpen(true)}
            >
              <Search size={16} />
              <span className="rail-row-label hide-collapsed">搜索</span>
              <span className="kbd hide-collapsed">⌘K</span>
            </button>

            <button
              type="button"
              className={`rail-row${route.kind === 'home' ? ' active' : ''}`}
              title="今日复习"
              onClick={() => setRoute({ kind: 'home' })}
            >
              <Cards size={16} />
              <span className="rail-row-label hide-collapsed">今日复习</span>
            </button>

            <button
              type="button"
              className={`rail-row${route.kind === 'lecture' ? ' active' : ''}`}
              title="讲义"
              onClick={() => setRoute({ kind: 'lecture' })}
            >
              <BookOpen size={16} />
              <span className="rail-row-label hide-collapsed">讲义</span>
            </button>

            <button
              type="button"
              className={`rail-row${route.kind === 'stats' ? ' active' : ''}`}
              title="数据统计"
              onClick={() => setRoute({ kind: 'stats' })}
            >
              <BarChart3 size={16} />
              <span className="rail-row-label hide-collapsed">数据统计</span>
            </button>

            <button
              type="button"
              className={`rail-row${route.kind === 'ingest' ? ' active' : ''}`}
              title={overview.hasKimiKey ? '收口审卡' : '图片与草稿'}
              onClick={() => setRoute({ kind: 'ingest' })}
            >
              <Inbox size={16} />
              <span className="rail-row-label hide-collapsed">{overview.hasKimiKey ? '收口审卡' : '图片与草稿'}</span>
              {overview.pendingDrafts > 0 && (
                <span className="rail-count hide-collapsed">{overview.pendingDrafts}</span>
              )}
            </button>

            <button
              type="button"
              className="rail-row"
              title="顽固错卡"
              onClick={() => startReview(undefined, 'leeches')}
            >
              <AlertCircle size={16} />
              <span className="rail-row-label hide-collapsed">顽固错卡</span>
              {overview.totalLeeches > 0 && (
                <span className="rail-count danger hide-collapsed">{overview.totalLeeches}</span>
              )}
            </button>
          </nav>

        </div>

        <div className="sidebar-foot">
          <button
            type="button"
            className="rail-row"
            title="导入本机 Anki"
            disabled={importingAnki}
            onClick={() => handleImportAnki()}
          >
            <Download size={16} />
            <span className="rail-row-label hide-collapsed">
              {importingAnki ? '正在导入…' : '导入本机 Anki'}
            </span>
          </button>
          <button
            type="button"
            title="设置"
            className={`rail-row${route.kind === 'settings' ? ' active' : ''}`}
            onClick={() => setRoute({ kind: 'settings' })}
          >
            <Settings size={16} />
            <span className="rail-row-label hide-collapsed">设置</span>
          </button>
        </div>
      </aside>

      <main className="surface-pane">
        {route.kind !== 'review' && route.kind !== 'lecture' && (
          <div className="surface-bar clean" data-tauri-drag-region>
            <span className="crumbs">
              {route.kind === 'stats' && '学习数据统计'}
              {route.kind === 'deck' && `${route.deckName} · ${route.deckId}.md`}
              {route.kind === 'ingest' && (overview.hasKimiKey ? '资料收口与审卡' : '图片与草稿')}
              {route.kind === 'settings' && '设置与外观'}
            </span>
          </div>
        )}

        {review && (
          <ReviewView
            returnLabel={review.back?.kind === 'lecture' ? '回到讲义' : '返回今日复习'}
            paused={!inReview}
            cards={review.cards}
            passFailMode={passFailMode}
            cjkFont={cjkFont}
            hasKimiKey={overview.hasKimiKey}
            dueLeft={
              review.mode === 'leeches' || review.back?.kind === 'lecture'
                ? 0
                : review.deckId
                  ? (overview.decks.find((d) => d.deckId === review.deckId)?.due ?? 0)
                  : overview.totalDue
            }
            sessionSize={sessionSize}
            onContinue={() => void startReview(review.deckId, review.mode, undefined, review.back)}
            onExit={() => {
              void refresh();
              setRoute(review.back ?? { kind: 'home' });
            }}
            onToggleCjkFont={toggleCjkFont}
            onGoSettings={() => setRoute({ kind: 'settings' })}
            onDataChanged={refresh}
            onToast={showToast}
          />
        )}

        {inReview ? null : route.kind === 'lecture' ? (
          <LectureView
            hasKimiKey={overview.hasKimiKey}
            onReview={(deckId, file) => void startReview(deckId, 'due', null, route, file)}
            onDataChanged={refresh}
            onToast={showToast}
          />
        ) : (
          <div className="surface-scroll">
            {route.kind === 'home' && (
              <HomeView
                overview={overview}
                importingAnki={importingAnki}
                sessionSize={sessionSize}
                onChangeSessionSize={changeSessionSize}
                onStartReview={(deckId, mode) => void startReview(deckId, mode)}
                onOpenDeck={(deckId) => {
                  const found = overview.decks.find((d) => d.deckId === deckId);
                  setRoute({ kind: 'deck', deckId, deckName: found?.deckName ?? deckId });
                }}
                onImportAnki={() => handleImportAnki()}
                onLecture={() => void openLecture()}
                onOpenQuickCapture={openMake}
                onCreateDeck={handleCreateDeck}
                onOpenDecksFolder={() => void ipc.openDecksFolder()}
              />
            )}

            {route.kind === 'make' && (
              <MakeView
                hasKimiKey={overview.hasKimiKey}
                decks={overview.decks}
                onBackToReview={route.paused && (() => setRoute(route.paused!))}
                onOpenForm={(deckId) => {
                  setCaptureDeck(deckId);
                  setCaptureOpen(true);
                }}
                onDataChanged={refresh}
                onToast={showToast}
              />
            )}

            {route.kind === 'stats' && <StatsView onToast={showToast} />}

            {route.kind === 'deck' && (
              <DeckView
                deckId={route.deckId}
                deckName={route.deckName}
                refreshToken={refreshToken}
                onStartReview={(deckId) => startReview(deckId, 'due', null)}
                onDataChanged={refresh}
                onToast={showToast}
              />
            )}

            {route.kind === 'ingest' && (
              <IngestView
                decks={overview.decks}
                hasKimiKey={overview.hasKimiKey}
                onDataChanged={refresh}
                onToast={showToast}
              />
            )}

            {route.kind === 'settings' && (
              <SettingsView
                pendingSyncEvents={overview.pendingSyncEvents}
                themeMode={themeMode}
                accent={accent}
                cjkFont={cjkFont}
                onChangeTheme={(m) => {
                  setThemeMode(m);
                  localStorage.setItem('aa:theme', m);
                }}
                onChangeAccent={(a) => {
                  setAccent(a);
                  localStorage.setItem('aa:accent', a);
                }}
                onChangeCjkFont={(f) => {
                  setCjkFont(f);
                  localStorage.setItem('aa:cjkfont', f);
                }}
                onSaved={refresh}
                onImportAnki={handleImportAnki}
                importingAnki={importingAnki}
                onToast={showToast}
              />
            )}
          </div>
        )}
      </main>

      <nav className="mobile-tabbar" aria-label="移动导航">
        <button
          type="button"
          className={`mobile-tab${route.kind === 'home' ? ' active' : ''}`}
          onClick={() => setRoute({ kind: 'home' })}
        >
          <Cards size={18} />
          <span>今日</span>
        </button>
        <button
          type="button"
          className={`mobile-tab${route.kind === 'lecture' ? ' active' : ''}`}
          onClick={() => setRoute({ kind: 'lecture' })}
        >
          <BookOpen size={18} />
          <span>讲义</span>
        </button>
        <button
          type="button"
          className={`mobile-tab${route.kind === 'stats' ? ' active' : ''}`}
          onClick={() => setRoute({ kind: 'stats' })}
        >
          <BarChart3 size={18} />
          <span>统计</span>
        </button>
        <button
          type="button"
          className={`mobile-tab${route.kind === 'ingest' ? ' active' : ''}`}
          onClick={() => setRoute({ kind: 'ingest' })}
        >
          <Inbox size={18} />
          <span>{overview.hasKimiKey ? '收口' : '图片'}</span>
        </button>
        <button type="button" className="mobile-tab" onClick={openMake}>
          <Plus size={18} />
          <span>做卡</span>
        </button>
        <button
          type="button"
          className={`mobile-tab${route.kind === 'settings' ? ' active' : ''}`}
          onClick={() => setRoute({ kind: 'settings' })}
        >
          <Settings size={18} />
          <span>设置</span>
        </button>
      </nav>

      <SearchSpotlight
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        onSelectDeck={(deckId, deckName) => setRoute({ kind: 'deck', deckId, deckName })}
      />

      <QuickCaptureSheet
        open={captureOpen}
        initialDeck={captureDeck}
        decks={overview.decks}
        onClose={() => setCaptureOpen(false)}
        onCreated={async () => void (await refresh())}
        onToast={showToast}
      />

      {toast && (
        <div className={`toast${toast.isErr ? ' err' : ''}`} role="status">
          {toast.msg}
        </div>
      )}
    </div>
  );
}
