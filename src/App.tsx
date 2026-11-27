import { useCallback, useEffect, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import {
  AlertCircle,
  BarChart3,
  BookOpen,
  Download,
  FileText,
  Inbox,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Search,
  Settings,
} from 'lucide-react';
import type { CardWithState, WorkspaceOverview } from './types.js';
import { ipc } from './ipc.js';
import { HomeView } from './components/HomeView.js';
import { ReviewView } from './components/ReviewView.js';
import { DeckView } from './components/DeckView.js';
import { IngestView } from './components/IngestView.js';
import { StatsView } from './components/StatsView.js';
import {
  SettingsView,
  applyAppearance,
  type AccentName,
  type CjkFontName,
  type ThemeMode,
} from './components/SettingsView.js';
import { QuickCaptureSheet, SearchSpotlight } from './components/Overlays.js';

type RouteState =
  | { kind: 'home' }
  | { kind: 'stats' }
  | { kind: 'review'; cards: CardWithState[]; title: string }
  | { kind: 'deck'; deckId: string; deckName: string }
  | { kind: 'ingest' }
  | { kind: 'settings' };

export default function App() {
  const [overview, setOverview] = useState<WorkspaceOverview | null>(null);
  const [passFailMode, setPassFailMode] = useState(true);
  const [route, setRoute] = useState<RouteState>({ kind: 'home' });
  const [importingAnki, setImportingAnki] = useState(false);
  const [toast, setToast] = useState<{ msg: string; isErr?: boolean } | null>(null);
  const [creatingDeck, setCreatingDeck] = useState(false);
  const [newDeckName, setNewDeckName] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [captureOpen, setCaptureOpen] = useState(false);
  const [refreshToken, setRefreshToken] = useState(0);
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem('aa:sidebar') === '1');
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

  const toggleSidebar = () => {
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
      setCaptureOpen(true);
    }).then((fn) => {
      unlistenCapture = fn;
    });

    return () => {
      unlistenDecks?.();
      unlistenCapture?.();
    };
  }, [refresh]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && (e.key === 'k' || e.key === 'K')) {
        e.preventDefault();
        setSearchOpen((v) => !v);
      } else if ((e.metaKey || e.ctrlKey) && (e.key === 'n' || e.key === 'N')) {
        e.preventDefault();
        setCaptureOpen(true);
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
  }, []);

  const startReview = async (deckId?: string, mode: 'due' | 'leeches' = 'due') => {
    try {
      const cards = await ipc.getCards(deckId, mode);
      if (cards.length === 0) {
        showToast(mode === 'leeches' ? '目前没有顽固错卡' : '目前没有到期卡片');
        return;
      }
      const deckName = deckId
        ? overview?.decks.find((d) => d.deckId === deckId)?.deckName ?? deckId
        : mode === 'leeches'
          ? '顽固错卡专攻'
          : '今日到期队列';
      setRoute({ kind: 'review', cards, title: deckName });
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

  const handleCreateDeck = async () => {
    const trimmed = newDeckName.trim();
    if (!trimmed) return;
    try {
      const created = await ipc.createDeck(trimmed, trimmed);
      setNewDeckName('');
      setCreatingDeck(false);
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
    <div className={`app-frame${collapsed ? ' collapsed' : ''}`}>
      <aside className="sidebar" aria-label="主导航">
        <div className="sidebar-top" data-tauri-drag-region>
          <button
            type="button"
            className="collapse-btn"
            aria-label={collapsed ? '展开侧栏' : '收起侧栏'}
            title="收起/展开侧栏 (⌘\)"
            onClick={toggleSidebar}
          >
            {collapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
          </button>
        </div>

        <button
          type="button"
          className="squish-btn full"
          title="快记一张卡片 (⌘N / ⌘⇧K)"
          onClick={() => setCaptureOpen(true)}
        >
          <Plus size={15} strokeWidth={2.4} style={{ flexShrink: 0 }} />
          <span className="hide-collapsed">快记一张</span>
        </button>

        <div className="sidebar-scroll">
          <nav className="rail-section">
            <button
              type="button"
              className="rail-row"
              title="搜索全部卡片 (⌘K)"
              onClick={() => setSearchOpen(true)}
            >
              <Search size={15} strokeWidth={1.8} style={{ flexShrink: 0 }} />
              <span className="rail-row-label hide-collapsed">搜索</span>
              <span className="kbd hide-collapsed">⌘K</span>
            </button>

            <button
              type="button"
              className={`rail-row${route.kind === 'home' ? ' active' : ''}`}
              title="今日复习"
              onClick={() => setRoute({ kind: 'home' })}
            >
              <BookOpen size={15} strokeWidth={1.8} style={{ flexShrink: 0 }} />
              <span className="rail-row-label hide-collapsed">今日复习</span>
              <span className={`rail-count hide-collapsed${overview.totalDue > 0 ? ' hot' : ''}`}>
                {overview.totalDue}
              </span>
            </button>

            <button
              type="button"
              className={`rail-row${route.kind === 'stats' ? ' active' : ''}`}
              title="数据统计"
              onClick={() => setRoute({ kind: 'stats' })}
            >
              <BarChart3 size={15} strokeWidth={1.8} style={{ flexShrink: 0 }} />
              <span className="rail-row-label hide-collapsed">数据统计</span>
            </button>

            <button
              type="button"
              className={`rail-row${route.kind === 'ingest' ? ' active' : ''}`}
              title="收口审卡"
              onClick={() => setRoute({ kind: 'ingest' })}
            >
              <Inbox size={15} strokeWidth={1.8} style={{ flexShrink: 0 }} />
              <span className="rail-row-label hide-collapsed">收口审卡</span>
              <span className="rail-count hide-collapsed">{overview.pendingDrafts}</span>
            </button>

            <button
              type="button"
              className="rail-row"
              title="顽固错卡"
              onClick={() => startReview(undefined, 'leeches')}
            >
              <AlertCircle size={15} strokeWidth={1.8} style={{ flexShrink: 0 }} />
              <span className="rail-row-label hide-collapsed">顽固错卡</span>
              <span className={`rail-count hide-collapsed${overview.totalLeeches > 0 ? ' danger' : ''}`}>
                {overview.totalLeeches}
              </span>
            </button>
          </nav>

          <div className="rail-section">
            <div className="rail-head">
              <span>Decks</span>
              <button
                type="button"
                className="icon-btn"
                style={{ width: 22, height: 22 }}
                aria-label="新建卡组"
                onClick={() => setCreatingDeck((v) => !v)}
              >
                <Plus size={13} />
              </button>
            </div>

            {creatingDeck && !collapsed && (
              <form
                style={{ padding: '2px 2px 6px' }}
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleCreateDeck();
                }}
              >
                <input
                  className="input"
                  style={{ padding: '6px 9px', fontSize: 12.5 }}
                  placeholder="卡组名，回车创建"
                  value={newDeckName}
                  onChange={(e) => setNewDeckName(e.target.value)}
                  autoFocus
                />
              </form>
            )}

            {overview.decks.map((d) => (
              <button
                key={d.deckId}
                type="button"
                title={d.deckName}
                className={`rail-row${route.kind === 'deck' && route.deckId === d.deckId ? ' active' : ''}`}
                onClick={() => setRoute({ kind: 'deck', deckId: d.deckId, deckName: d.deckName })}
              >
                <FileText size={14} strokeWidth={1.75} style={{ flexShrink: 0 }} />
                <span className="rail-row-label hide-collapsed">{d.deckName}</span>
                <span className={`rail-count hide-collapsed${d.due > 0 ? ' hot' : ''}`}>
                  {d.due || d.total}
                </span>
              </button>
            ))}
          </div>
        </div>

        <div className="sidebar-foot">
          <button
            type="button"
            className="rail-row"
            title="导入本机 Anki"
            disabled={importingAnki}
            onClick={() => handleImportAnki()}
          >
            <Download size={14} strokeWidth={1.8} style={{ flexShrink: 0 }} />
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
            <Settings size={14} strokeWidth={1.8} style={{ flexShrink: 0 }} />
            <span className="rail-row-label hide-collapsed">设置</span>
          </button>
        </div>
      </aside>

      <main className="surface-pane">
        {route.kind !== 'review' && (
          <div className="surface-bar clean" data-tauri-drag-region>
            <span className="crumbs">
              {route.kind === 'home' && 'Agent Anki · FSRS-7'}
              {route.kind === 'stats' && '学习数据统计'}
              {route.kind === 'deck' && `${route.deckName} · ${route.deckId}.md`}
              {route.kind === 'ingest' && '资料收口与审卡'}
              {route.kind === 'settings' && '设置与外观'}
            </span>
          </div>
        )}

        {route.kind === 'review' ? (
          <ReviewView
            cards={route.cards}
            passFailMode={passFailMode}
            cjkFont={cjkFont}
            hasKimiKey={overview.hasKimiKey}
            title={route.title}
            onExit={() => {
              void refresh();
              setRoute({ kind: 'home' });
            }}
            onToggleCjkFont={toggleCjkFont}
            onGoSettings={() => setRoute({ kind: 'settings' })}
            onDataChanged={refresh}
            onToast={showToast}
          />
        ) : (
          <div className="surface-scroll">
            {route.kind === 'home' && (
              <HomeView
                overview={overview}
                importingAnki={importingAnki}
                onStartReview={startReview}
                onOpenDeck={(deckId) => {
                  const found = overview.decks.find((d) => d.deckId === deckId);
                  setRoute({ kind: 'deck', deckId, deckName: found?.deckName ?? deckId });
                }}
                onGoIngest={() => setRoute({ kind: 'ingest' })}
                onImportAnki={() => handleImportAnki()}
                onOpenQuickCapture={() => setCaptureOpen(true)}
                onOpenDecksFolder={() => void ipc.openDecksFolder()}
              />
            )}

            {route.kind === 'stats' && <StatsView onToast={showToast} />}

            {route.kind === 'deck' && (
              <DeckView
                deckId={route.deckId}
                deckName={route.deckName}
                refreshToken={refreshToken}
                onStartReview={(deckId) => startReview(deckId, 'due')}
                onDataChanged={refresh}
                onToast={showToast}
              />
            )}

            {route.kind === 'ingest' && (
              <IngestView
                decks={overview.decks}
                hasKimiKey={overview.hasKimiKey}
                onGoSettings={() => setRoute({ kind: 'settings' })}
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
          <BookOpen size={18} />
          <span>今日</span>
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
          <span>收口</span>
        </button>
        <button type="button" className="mobile-tab" onClick={() => setCaptureOpen(true)}>
          <Plus size={18} />
          <span>快记</span>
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
        decks={overview.decks}
        onClose={() => setCaptureOpen(false)}
        onCreated={refresh}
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
