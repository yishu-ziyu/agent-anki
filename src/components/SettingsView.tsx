import { useEffect, useState } from 'react';
import {
  Check,
  CloudUpload,
  Cpu,
  Download,
  FolderOpen,
  FolderSearch,
  PlugZap,
  Puzzle,
  RotateCcw,
  Save,
  ShieldCheck,
} from '../icons.js';
import type {
  AnkiConnectStatus,
  FsrsOptimizationReport,
  PluginSummary,
  PublicSettings,
  SyncReport,
} from '../types.js';
import { ipc } from '../ipc.js';

export type ThemeMode = 'system' | 'light' | 'dark';
export type AccentName = 'graphite' | 'meadow' | 'ocean' | 'cherry' | 'tangerine';
export type CjkFontName = 'songti' | 'wenkai';

export function applyAppearance(mode: ThemeMode, accent: AccentName, cjkFont: CjkFontName) {
  const root = document.documentElement;
  const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  const isDark = mode === 'dark' || (mode === 'system' && prefersDark);
  root.classList.toggle('dark', isDark);
  if (accent === 'graphite') {
    root.removeAttribute('data-accent');
  } else {
    root.setAttribute('data-accent', accent);
  }
  if (cjkFont === 'wenkai') {
    root.setAttribute('data-cjk-font', 'wenkai');
  } else {
    root.removeAttribute('data-cjk-font');
  }
}

const ACCENTS: Array<{ id: AccentName; label: string; color: string }> = [
  { id: 'graphite', label: '石墨单色', color: '#242424' },
  { id: 'meadow', label: '草甸绿', color: '#2d7a58' },
  { id: 'ocean', label: '深海蓝', color: '#2a6fd6' },
  { id: 'cherry', label: '樱桃红', color: '#c43a31' },
  { id: 'tangerine', label: '暖柑橘', color: '#d46b24' },
];

interface SettingsViewProps {
  pendingSyncEvents: number;
  themeMode: ThemeMode;
  accent: AccentName;
  cjkFont: CjkFontName;
  onChangeTheme: (m: ThemeMode) => void;
  onChangeAccent: (a: AccentName) => void;
  onChangeCjkFont: (f: CjkFontName) => void;
  onSaved: () => Promise<unknown>;
  onImportAnki: (customPath?: string) => Promise<void>;
  importingAnki: boolean;
  onToast: (msg: string, isErr?: boolean) => void;
}

export function SettingsView({
  pendingSyncEvents,
  themeMode,
  accent,
  cjkFont,
  onChangeTheme,
  onChangeAccent,
  onChangeCjkFont,
  onSaved,
  onImportAnki,
  importingAnki,
  onToast,
}: SettingsViewProps) {
  const [loaded, setLoaded] = useState<PublicSettings | null>(null);
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [baseUrl, setBaseUrl] = useState('https://api.kimi.com/coding/v1');
  const [model, setModel] = useState('kimi-for-coding-highspeed');
  const [passFailMode, setPassFailMode] = useState(true);
  const [serifQuestions, setSerifQuestions] = useState(false);
  const [leechThreshold, setLeechThreshold] = useState(2);
  const [ankiPath, setAnkiPath] = useState('');

  const [desiredRetention, setDesiredRetention] = useState(0.9);
  const [enableFuzz, setEnableFuzz] = useState(true);
  const [fsrsReport, setFsrsReport] = useState<FsrsOptimizationReport | null>(null);
  const [optimizing, setOptimizing] = useState(false);

  const [syncServerUrl, setSyncServerUrl] = useState('');
  const [syncTokenInput, setSyncTokenInput] = useState('');
  const [syncing, setSyncing] = useState(false);
  const [syncResult, setSyncResult] = useState<SyncReport | null>(null);

  const [plugins, setPlugins] = useState<PluginSummary[]>([]);
  const [togglingPlugin, setTogglingPlugin] = useState<string | null>(null);

  const [ankiConnectEnabled, setAnkiConnectEnabled] = useState(false);
  const [ankiConnectPort, setAnkiConnectPort] = useState(8767);
  const [ankiConnectKeyInput, setAnkiConnectKeyInput] = useState('');
  const [ankiConnectOrigins, setAnkiConnectOrigins] = useState('http://localhost,http://127.0.0.1');
  const [acStatus, setAcStatus] = useState<AnkiConnectStatus | null>(null);

  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    message: string;
    models: string[];
  } | null>(null);
  const [saving, setSaving] = useState(false);

  const hydrate = (s: PublicSettings) => {
    setLoaded(s);
    setBaseUrl(s.kimiBaseUrl);
    setModel(s.kimiModel);
    setPassFailMode(s.passFailMode);
    setSerifQuestions(s.serifQuestions);
    setLeechThreshold(s.leechThreshold);
    setAnkiPath(s.ankiCollectionPath);
    setDesiredRetention(s.desiredRetention);
    setEnableFuzz(s.enableFuzz);
    setFsrsReport(s.fsrsReport);
    setSyncServerUrl(s.syncServerUrl);
    setAnkiConnectEnabled(s.ankiConnectEnabled);
    setAnkiConnectPort(s.ankiConnectPort);
    setAnkiConnectOrigins(s.ankiConnectOrigins);
  };

  useEffect(() => {
    void ipc.getSettings().then(hydrate);
    void ipc.listPlugins().then(setPlugins).catch(() => {});
    void ipc.ankiConnectStatus().then(setAcStatus).catch(() => {});
  }, []);

  const handleTogglePlugin = async (plugin: PluginSummary) => {
    if (togglingPlugin) return;
    setTogglingPlugin(plugin.id);
    try {
      const next = await ipc.setPluginEnabled(plugin.id, !plugin.enabled);
      setPlugins(next);
      onToast(
        !plugin.enabled
          ? `已审核并启用扩展「${plugin.name}」`
          : `已停用扩展「${plugin.name}」`
      );
    } catch (err) {
      onToast(String(err), true);
    } finally {
      setTogglingPlugin(null);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const updated = await ipc.saveSettings({
        kimiApiKey: apiKeyInput.trim() ? apiKeyInput.trim() : '__KEEP__',
        kimiBaseUrl: baseUrl,
        kimiModel: model,
        passFailMode,
        serifQuestions,
        leechThreshold,
        ankiCollectionPath: ankiPath,
        desiredRetention,
        enableFuzz,
        syncServerUrl,
        syncToken: syncTokenInput.trim() ? syncTokenInput.trim() : '__KEEP__',
        ankiConnectEnabled,
        ankiConnectPort,
        ankiConnectApiKey: ankiConnectKeyInput.trim() ? ankiConnectKeyInput.trim() : '__KEEP__',
        ankiConnectOrigins,
      });
      hydrate(updated);
      setApiKeyInput('');
      setSyncTokenInput('');
      setAnkiConnectKeyInput('');
      const nextAc = await ipc.ankiConnectStatus().catch(() => null);
      if (nextAc) setAcStatus(nextAc);
      await onSaved();
      onToast('设置已保存');
    } catch (err) {
      onToast(String(err), true);
    } finally {
      setSaving(false);
    }
  };

  const handleOptimizeFsrs = async () => {
    if (optimizing) return;
    setOptimizing(true);
    try {
      const rep = await ipc.optimizeFsrs(ankiPath.trim() || undefined);
      setFsrsReport(rep);
      const updated = await ipc.getSettings();
      hydrate(updated);
      await onSaved();
      onToast(
        `FSRS-7 拟合完成 (${rep.durationMs}ms)：LogLoss ${rep.defaultLogLoss.toFixed(4)} → ${rep.optimizedLogLoss.toFixed(4)}`
      );
    } catch (err) {
      onToast(String(err), true);
    } finally {
      setOptimizing(false);
    }
  };

  const handleResetFsrs = async () => {
    try {
      const updated = await ipc.resetFsrsParameters();
      hydrate(updated);
      await onSaved();
      onToast('已恢复官方默认 FSRS-7 参数');
    } catch (err) {
      onToast(String(err), true);
    }
  };

  const handleSyncNow = async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      if (syncServerUrl.trim() !== (loaded?.syncServerUrl ?? '') || syncTokenInput.trim()) {
        const updated = await ipc.saveSettings({
          syncServerUrl,
          syncToken: syncTokenInput.trim() ? syncTokenInput.trim() : '__KEEP__',
        });
        hydrate(updated);
        setSyncTokenInput('');
      }
      const rep = await ipc.syncNow();
      setSyncResult(rep);
      const updated = await ipc.getSettings();
      hydrate(updated);
      await onSaved();
      onToast(
        `同步完成 (seq=${rep.nextSeq})：推送 ${rep.pushedEvents} 事件 / ${rep.pushedDecks} 卡组，拉取 ${rep.pulledChanges} 变更`
      );
    } catch (err) {
      onToast(String(err), true);
    } finally {
      setSyncing(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await ipc.testKimi({
        kimiApiKey: apiKeyInput.trim() ? apiKeyInput.trim() : '__KEEP__',
        kimiBaseUrl: baseUrl,
        kimiModel: model,
      });
      setTestResult(res);
    } catch (err) {
      setTestResult({ ok: false, models: [], message: String(err) });
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="page-wrap">
      <header className="page-head">
        <div>
          <h1 className="page-title">设置与外观</h1>
          <p className="page-sub">
            管理外观、复习方式和本机 Anki 导入路径。
          </p>
        </div>
      </header>

      <section className="panel">
        <div className="section-bar" style={{ fontSize: 14, color: 'var(--fg)', marginBottom: 14 }}>
          <span>外观与字体</span>
        </div>

        <div className="field">
          <label>深浅模式</label>
          <div>
            <div className="seg-tabs">
              {(
                [
                  ['system', '跟随系统'],
                  ['light', '浅色'],
                  ['dark', '深色'],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  className={`seg-tab${themeMode === id ? ' active' : ''}`}
                  onClick={() => onChangeTheme(id)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="field">
          <label>中文字体（英文与数字固定 ChillDIN）</label>
          <div>
            <div className="seg-tabs">
              {(
                [
                  ['songti', '宋体-简 (默认 · 标题配 ChillDINGothic)'],
                  ['wenkai', '霞鹜文楷 (LXGW WenKai)'],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  className={`seg-tab${cjkFont === id ? ' active' : ''}`}
                  onClick={() => onChangeCjkFont(id)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <span className="field-help">
            ChillDIN、ChillDINGothic 与霞鹜文楷均已内嵌本地字体包 (SIL OFL 1.1),离线跨端一致渲染。
          </span>
        </div>

        <div className="field" style={{ marginBottom: 0 }}>
          <label>强调色（默认克制石墨单色）</label>
          <div className="swatch-row">
            {ACCENTS.map((a) => (
              <button
                key={a.id}
                type="button"
                className={`swatch-btn${accent === a.id ? ' active' : ''}`}
                onClick={() => onChangeAccent(a.id)}
              >
                <span className="swatch-dot" style={{ background: a.color }} />
                {a.label}
              </button>
            ))}
          </div>
        </div>
      </section>

      {loaded && loaded.keyStorage !== '本地预览' && <section className="panel">
        <div className="section-bar" style={{ fontSize: 14, color: 'var(--fg)', marginBottom: 14 }}>
          <span>Kimi Code 套餐接入</span>
          <span className="pill">
            <ShieldCheck size={12} style={{ marginRight: 4 }} />
            {loaded?.keyStorage || '系统钥匙串'}
          </span>
        </div>

        <div className="field">
          <label>Kimi Code API Key</label>
          <input
            className="input"
            type="password"
            placeholder={
              loaded?.hasKimiKey
                ? `已配置（${loaded.kimiApiKeyMasked}），留空保持不变`
                : '粘贴你的 Kimi Code 套餐 API Key'
            }
            value={apiKeyInput}
            onChange={(e) => setApiKeyInput(e.target.value)}
          />
          <span className="field-help">密钥仅存本机安全存储，绝不向界面明文回传。</span>
        </div>

        <div className="field">
          <label>接口地址（Base URL）</label>
          <input className="input" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} />
          <div className="btn-row" style={{ marginTop: 4 }}>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setBaseUrl('https://api.kimi.com/coding/v1')}
            >
              Kimi Code（OpenAI 兼容）
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setBaseUrl('https://api.kimi.com/coding')}
            >
              Kimi Code（Anthropic 兼容）
            </button>
          </div>
        </div>

        <div className="field">
          <label>模型名称</label>
          <input className="input" value={model} onChange={(e) => setModel(e.target.value)} />
          <div className="btn-row" style={{ marginTop: 4 }}>
            {(testResult?.models.length
              ? testResult.models.slice(0, 6)
              : ['kimi-for-coding-highspeed', 'kimi-for-coding', 'k3', 'k3.1-pro']
            ).map((m) => (
              <button key={m} type="button" className="btn btn-sm" onClick={() => setModel(m)}>
                {m}
              </button>
            ))}
          </div>
        </div>

        {testResult && (
          <div className={`notice ${testResult.ok ? 'ok' : 'err'}`}>{testResult.message}</div>
        )}

        <div className="btn-row">
          <button type="button" className="btn" disabled={testing} onClick={handleTest}>
            <PlugZap size={14} />
            {testing ? '正在测试连接…' : '测试连接并拉取模型'}
          </button>
          <button type="button" className="squish-btn" disabled={saving} onClick={handleSave}>
            <Save size={14} />
            {saving ? '正在保存…' : '保存设置'}
          </button>
        </div>
      </section>}

      <section className="panel">
        <div className="section-bar" style={{ fontSize: 14, color: 'var(--fg)', marginBottom: 14 }}>
          <span>复习与阅读手感</span>
        </div>
        <div className="field">
          <label style={{ display: 'flex', alignItems: 'center', gap: 10, fontWeight: 400, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={passFailMode}
              onChange={(e) => setPassFailMode(e.target.checked)}
            />
            <span>默认双键模式（仅显示「没记住 / 记住了」，与 PassFail 2 习惯一致）</span>
          </label>
        </div>
        <div className="field" style={{ maxWidth: 260 }}>
          <label>顽固卡阈值（累计遗忘次数）</label>
          <input
            className="input"
            type="number"
            min={1}
            max={10}
            value={leechThreshold}
            onChange={(e) => setLeechThreshold(Math.max(1, Number(e.target.value)))}
          />
        </div>
        <button type="button" className="btn btn-sm" onClick={handleSave}>
          <Check size={13} />
          更新偏好
        </button>
      </section>

      <section className="panel">
        <div className="section-bar" style={{ fontSize: 14, color: 'var(--fg)', marginBottom: 14 }}>
          <span>本机 Anki 只读导入</span>
        </div>
        <div className="field">
          <label>collection.anki2 路径</label>
          <div style={{ display: 'flex', gap: 8 }}>
            <input className="input" value={ankiPath} onChange={(e) => setAnkiPath(e.target.value)} />
            <button
              type="button"
              className="btn"
              onClick={async () => {
                const picked = await ipc.pickAnkiCollection();
                if (picked) setAnkiPath(picked);
              }}
            >
              <FolderSearch size={14} />
              浏览
            </button>
          </div>
          <span className="field-help">
            只读导入，不会改动或锁死原来的 Anki 数据库；重复导入自动去重。
          </span>
        </div>
        <div className="btn-row">
          <button
            type="button"
            className="btn"
            disabled={importingAnki}
            onClick={() => onImportAnki(ankiPath)}
          >
            <Download size={14} />
            {importingAnki ? '正在导入…' : '立即导入并保留进度'}
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => void ipc.openDecksFolder()}
          >
            <FolderOpen size={14} />
            打开本地卡片文件夹
          </button>
        </div>
      </section>

      <details className="advanced-settings">
        <summary className="advanced-summary">
          <span>高级设置</span>
          <small>多端云同步、浏览器插件接口、FSRS 记忆参数与制卡扩展</small>
        </summary>
        <div className="advanced-body">
          <section className="panel">
        <div className="section-bar" style={{ fontSize: 14, color: 'var(--fg)', marginBottom: 14 }}>
          <span>FSRS-7 个性化记忆模型</span>
          <span className={`pill${loaded?.hasCustomFsrs ? ' due' : ''}`}>
            {loaded?.hasCustomFsrs ? '已启用个人拟合 34 维权重' : '官方默认 FSRS-7'}
          </span>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
          <div className="field">
            <label>目标记忆保留率 ({Math.round(desiredRetention * 100)}%)</label>
            <input
              type="range"
              min={0.80}
              max={0.95}
              step={0.01}
              value={desiredRetention}
              onChange={(e) => setDesiredRetention(Number(e.target.value))}
            />
            <span className="field-help">越高复习越勤,推荐 88% 到 92%。修改后自动重算排期并参与同步。</span>
          </div>
          <div className="field" style={{ justifyContent: 'center' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 10, fontWeight: 400, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={enableFuzz}
                onChange={(e) => setEnableFuzz(e.target.checked)}
              />
              <span>启用温和间隔抖动 (Fuzz, 满 4 天防扎堆)</span>
            </label>
            <span className="field-help">采用确定性哈希种子,多端同步重放结果完全一致。</span>
          </div>
        </div>

        {fsrsReport && (
          <div className="notice ok" style={{ marginTop: 4 }}>
            最近拟合 ({fsrsReport.modelVersion} · {fsrsReport.durationMs}ms): 使用 {fsrsReport.trainingItems} 条跨天样本
            ({fsrsReport.uniqueCards} 张卡, Anki {fsrsReport.ankiReviewsUsed} + 本地 {fsrsReport.localReviewsUsed}) ·
            LogLoss {fsrsReport.defaultLogLoss.toFixed(4)} → {fsrsReport.optimizedLogLoss.toFixed(4)} ·
            RMSE {fsrsReport.defaultRmseBins.toFixed(4)} → {fsrsReport.optimizedRmseBins.toFixed(4)}
            {fsrsReport.holdoutDefaultLogLoss != null && fsrsReport.holdoutOptimizedLogLoss != null
              ? ` · 留出集 ${fsrsReport.holdoutDefaultLogLoss.toFixed(4)} → ${fsrsReport.holdoutOptimizedLogLoss.toFixed(4)}`
              : ''}
          </div>
        )}

        <div className="btn-row">
          <button
            type="button"
            className="squish-btn"
            disabled={optimizing}
            onClick={handleOptimizeFsrs}
          >
            <Cpu size={14} />
            {optimizing ? '正在拟合 FSRS-7…' : '用 Anki + 本地记录拟合参数'}
          </button>
          <button type="button" className="btn" onClick={handleSave}>
            <Check size={13} />
            保存保留率与 Fuzz
          </button>
          {loaded?.hasCustomFsrs && (
            <button type="button" className="btn btn-ghost" onClick={handleResetFsrs}>
              <RotateCcw size={13} />
              恢复官方默认
            </button>
          )}
          {optimizing && <span className="text-shimmer">纯 Rust NEON 并行拟合中…</span>}
        </div>
      </section>

      <section className="panel">
        <div className="section-bar" style={{ fontSize: 14, color: 'var(--fg)', marginBottom: 14 }}>
          <span>PostgreSQL 16 多端云同步</span>
          <span className="pill">
            seq {loaded?.lastSyncSeq ?? 0} · 待推送 {pendingSyncEvents}
          </span>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
          <div className="field">
            <label>同步服务地址 (Axum + PG 16)</label>
            <input
              className="input"
              placeholder="http://127.0.0.1:8787 或你的云端 HTTPS 地址"
              value={syncServerUrl}
              onChange={(e) => setSyncServerUrl(e.target.value)}
            />
          </div>
          <div className="field">
            <label>设备同步令牌 (Bearer Token)</label>
            <input
              className="input"
              type="password"
              placeholder={
                loaded?.hasSyncToken
                  ? `已配置 (${loaded.syncTokenMasked}), 留空保持不变`
                  : '粘贴 anki-sync-server provision 生成的令牌'
              }
              value={syncTokenInput}
              onChange={(e) => setSyncTokenInput(e.target.value)}
            />
          </div>
        </div>

        <p className="field-help" style={{ margin: '0 0 12px' }}>
          本机设备号: <code>{loaded?.deviceId || '...'}</code>
          {loaded?.lastSyncAt ? ` · 上次同步: ${new Date(loaded.lastSyncAt).toLocaleString()}` : ''}
          {loaded?.hasKimiKey && ' · Kimi 密钥不随卡片同步。'}
        </p>

        {syncResult && (
          <div className="notice ok">
            同步完成 (seq={syncResult.nextSeq}): 推送 {syncResult.pushedEvents} 事件 / {syncResult.pushedUndos} 撤销 /
            {syncResult.pushedDecks} 卡组 · 拉取 {syncResult.pulledChanges} 变更 / {syncResult.pulledDecks} 卡组 ·
            重放 {syncResult.replayedCards} 张卡
            {syncResult.conflictFiles.length > 0
              ? ` · 已安全备份 ${syncResult.conflictFiles.length} 个冲突文件至 data/conflicts/`
              : ''}
          </div>
        )}

        <div className="btn-row">
          <button
            type="button"
            className="squish-btn"
            disabled={syncing || !syncServerUrl.trim()}
            onClick={handleSyncNow}
          >
            <CloudUpload size={14} />
            {syncing ? '正在双向同步…' : '立即双向同步'}
          </button>
          <button type="button" className="btn" disabled={saving} onClick={handleSave}>
            <Save size={14} />
            保存同步配置
          </button>
          {syncing && <span className="text-shimmer">正在核对游标并重放状态…</span>}
        </div>
      </section>

      <section className="panel">
        <div className="section-bar" style={{ fontSize: 14, color: 'var(--fg)', marginBottom: 14 }}>
          <span>声明式制卡扩展 (plugins/)</span>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            onClick={() => void ipc.openPluginsFolder()}
          >
            <FolderOpen size={13} />
            打开 plugins 目录
          </button>
        </div>

        <p className="field-help" style={{ margin: '0 0 12px' }}>
          仅支持声明式 <code>plugin.json</code>（卡组前缀路由 + 制卡/私教 Prompt 补充 + 质检阈值），不执行外部脚本。
          文件 SHA-256 变化时自动停用，需重新确认启用。
        </p>

        {plugins.length === 0 ? (
          <div className="notice">plugins/ 目录下暂未发现有效 plugin.json。</div>
        ) : (
          <div className="plugin-list">
            {plugins.map((p) => (
              <div key={p.id} className="plugin-item">
                <div className="plugin-meta">
                  <div className="plugin-head">
                    <Puzzle size={14} />
                    <strong>{p.name}</strong>
                    <code className="plugin-id">{p.id}</code>
                    {p.enabled ? (
                      <span className="pill due">已启用</span>
                    ) : p.needsReapproval ? (
                      <span className="pill leech">文件已改 · 待重新确认</span>
                    ) : (
                      <span className="pill">未启用</span>
                    )}
                  </div>
                  <p className="plugin-desc">{p.description}</p>
                  <div className="plugin-tags">
                    {p.profiles.map((pr) => (
                      <span key={pr.id} className="pill">
                        {pr.label}
                        {pr.deckPrefixes.length > 0 ? ` (${pr.deckPrefixes.join(', ')})` : ''}
                      </span>
                    ))}
                    <span className="plugin-sha">sha256: {p.sha256.slice(0, 12)}</span>
                  </div>
                </div>
                <button
                  type="button"
                  className={p.enabled ? 'btn btn-sm' : 'squish-btn btn-sm'}
                  disabled={togglingPlugin === p.id}
                  onClick={() => void handleTogglePlugin(p)}
                >
                  {p.enabled ? '停用' : p.needsReapproval ? '重新批准启用' : '启用'}
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="panel">
        <div className="section-bar" style={{ fontSize: 14, color: 'var(--fg)', marginBottom: 14 }}>
          <span>本机 AnkiConnect 兼容桥 (v6 · 127.0.0.1)</span>
          <span className={`pill${acStatus?.running ? ' due' : acStatus?.lastError ? ' leech' : ''}`}>
            {acStatus?.running
              ? `运行中 ${acStatus.bindAddr}`
              : acStatus?.lastError
                ? '启动失败'
                : '已关闭 (默认)'}
          </span>
        </div>

        <div className="field">
          <label style={{ display: 'flex', alignItems: 'center', gap: 10, fontWeight: 400, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={ankiConnectEnabled}
              onChange={(e) => setAnkiConnectEnabled(e.target.checked)}
            />
            <span>开启本机回环 HTTP 兼容桥（供浏览器划词插件或本机脚本调用 addNote / addNotes）</span>
          </label>
          <span className="field-help">
            严格绑定 127.0.0.1，校验唯一 Host 防 DNS 重绑定；storeMediaFile 仅接受 base64 data，禁用 path/url。
          </span>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: '140px 1fr', gap: 12 }}>
          <div className="field">
            <label>本机端口</label>
            <input
              className="input"
              type="number"
              min={1024}
              max={65535}
              value={ankiConnectPort}
              onChange={(e) => setAnkiConnectPort(Math.max(1024, Math.min(65535, Number(e.target.value) || 8767)))}
            />
          </div>
          <div className="field">
            <label>可选 API Key（留空则不校验 key 字段）</label>
            <input
              className="input"
              type="password"
              placeholder={
                loaded?.hasAnkiConnectKey
                  ? `已配置 (${loaded.ankiConnectKeyMasked}), 留空保持不变`
                  : '建议设置共享口令以防本机其他页面滥用'
              }
              value={ankiConnectKeyInput}
              onChange={(e) => setAnkiConnectKeyInput(e.target.value)}
            />
          </div>
        </div>

        <div className="field">
          <label>允许的浏览器 Origin 白名单（逗号分隔，自动拒绝 * 和 null）</label>
          <input
            className="input"
            value={ankiConnectOrigins}
            onChange={(e) => setAnkiConnectOrigins(e.target.value)}
            placeholder="http://localhost,http://127.0.0.1"
          />
        </div>

        {acStatus?.lastError && <div className="notice err">{acStatus.lastError}</div>}

        <button type="button" className="btn" disabled={saving} onClick={handleSave}>
          <Save size={14} />
          保存并应用桥接状态
        </button>
      </section>
        </div>
      </details>
    </div>
  );
}
