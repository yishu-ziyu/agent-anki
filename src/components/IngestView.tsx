import { useEffect, useState } from 'react';
import { Check, FileUp, Layers, Sparkles, Trash2 } from 'lucide-react';
import type {
  CurateLoopResult,
  DeckSummary,
  DraftCard,
  MaterialMapResult,
  PluginProfileSummary,
} from '../types.js';
import { ipc } from '../ipc.js';
import { OcclusionModal } from './OcclusionModal.js';

interface IngestViewProps {
  decks: DeckSummary[];
  hasKimiKey: boolean;
  onGoSettings: () => void;
  onDataChanged: () => Promise<void>;
  onToast: (msg: string, isErr?: boolean) => void;
}

export function IngestView({
  decks,
  hasKimiKey,
  onGoSettings,
  onDataChanged,
  onToast,
}: IngestViewProps) {
  const [targetDeckId, setTargetDeckId] = useState(decks[0]?.deckId || 'inbox');
  const [profile, setProfile] = useState<string>('auto');
  const [pluginProfiles, setPluginProfiles] = useState<PluginProfileSummary[]>([]);
  const [source, setSource] = useState('');
  const [text, setText] = useState('');
  const [maxCards, setMaxCards] = useState(6);
  const [extracting, setExtracting] = useState(false);
  const [mapping, setMapping] = useState(false);
  const [materialMap, setMaterialMap] = useState<MaterialMapResult | null>(null);
  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([]);
  const [unfamiliarBasics, setUnfamiliarBasics] = useState<string[]>([]);
  const [lastRun, setLastRun] = useState<CurateLoopResult | null>(null);
  const [showTrace, setShowTrace] = useState(false);
  const [occlusionOpen, setOcclusionOpen] = useState(false);
  const [drafts, setDrafts] = useState<DraftCard[]>([]);
  const [acceptingId, setAcceptingId] = useState<string | null>(null);
  const [edits, setEdits] = useState<
    Record<
      string,
      { question: string; answer: string; hint: string; deckId: string; rawCloze: string }
    >
  >({});

  const loadDrafts = async () => {
    const list = await ipc.listDrafts();
    setDrafts(list);
    setEdits((prev) => {
      const next = { ...prev };
      for (const d of list) {
        if (!next[d.id]) {
          next[d.id] = {
            question: d.question,
            answer: d.answer,
            hint: d.hint,
            deckId: d.deckId,
            rawCloze: d.rawCloze ?? '',
          };
        }
      }
      return next;
    });
  };

  useEffect(() => {
    void loadDrafts();
    void ipc
      .listPlugins()
      .then((list) => {
        const enabledProfiles = list.filter((p) => p.enabled).flatMap((p) => p.profiles);
        setPluginProfiles(enabledProfiles);
      })
      .catch(() => {});
  }, []);

  const handlePreviewMap = async () => {
    if (!text.trim() || mapping || extracting) return;
    setMapping(true);
    try {
      const map = await ipc.previewMaterialMap({
        text,
        source: source.trim() || '粘贴笔记',
      });
      setMaterialMap(map);
      setSelectedNodeIds(map.nodes.filter((n) => n.recommended).map((n) => n.id));
      setUnfamiliarBasics([]);
    } catch (err) {
      onToast(String(err), true);
    } finally {
      setMapping(false);
    }
  };

  const handleExtractText = async (useMaterialMap = false) => {
    if (!text.trim() || extracting || mapping) return;
    setExtracting(true);
    try {
      const focusNodes =
        useMaterialMap && materialMap
          ? materialMap.nodes
              .filter((n) => selectedNodeIds.includes(n.id))
              .map((n) => `[${n.kind}] ${n.title}：${n.summary}`)
          : undefined;
      const basics =
        useMaterialMap && unfamiliarBasics.length > 0 ? unfamiliarBasics : undefined;
      const res = await ipc.ingestText({
        text,
        source: source.trim() || '粘贴笔记',
        targetDeckId: targetDeckId.trim() || 'inbox',
        profile: profile === 'auto' ? undefined : profile,
        maxCards,
        focusNodes,
        unfamiliarBasics: basics,
      });
      setText('');
      setMaterialMap(null);
      setSelectedNodeIds([]);
      setUnfamiliarBasics([]);
      setLastRun(res);
      await loadDrafts();
      await onDataChanged();
      onToast(
        `Agent 质检完成 (${res.callsUsed} 轮, 自修 ${res.repairedCount} 张), 产出 ${res.drafts.length} 张草稿`
      );
    } catch (err) {
      onToast(String(err), true);
    } finally {
      setExtracting(false);
    }
  };

  const handlePickPdf = async () => {
    if (extracting) return;
    setExtracting(true);
    try {
      const res = await ipc.pickAndIngestPdf(
        targetDeckId.trim() || 'inbox',
        maxCards,
        profile === 'auto' ? undefined : profile
      );
      if (!res) {
        setExtracting(false);
        return;
      }
      setLastRun(res.result);
      await loadDrafts();
      await onDataChanged();
      onToast(
        `已从 PDF 提取 ${res.extractedChars} 字, Agent 质检 ${res.result.callsUsed} 轮, 产出 ${res.result.drafts.length} 张待审草稿`
      );
    } catch (err) {
      onToast(String(err), true);
    } finally {
      setExtracting(false);
    }
  };

  const handleAccept = async (draftId: string) => {
    if (acceptingId) return;
    setAcceptingId(draftId);
    try {
      await ipc.acceptDraft(draftId, edits[draftId]);
      setDrafts((prev) => prev.filter((d) => d.id !== draftId));
      await onDataChanged();
      onToast('已写入本地 .md 卡组');
    } catch (err) {
      onToast(String(err), true);
    } finally {
      setAcceptingId(null);
    }
  };

  const handleDiscard = async (draftId: string) => {
    try {
      await ipc.discardDraft(draftId);
      setDrafts((prev) => prev.filter((d) => d.id !== draftId));
      await onDataChanged();
    } catch (err) {
      onToast(String(err), true);
    }
  };

  return (
    <div className="page-wrap">
      <header className="page-head">
        <div>
          <h1 className="page-title">资料收口与审卡</h1>
          <p className="page-sub">
            选 PDF、粘贴文章或做截图遮挡。制卡 Agent 先查已有卡库、硬检拆单点再交给你逐张拍板。
          </p>
        </div>
        <button type="button" className="btn" onClick={() => setOcclusionOpen(true)}>
          <Layers size={14} />
          截图 / 图像遮挡制卡
        </button>
      </header>

      {!hasKimiKey && (
        <div className="notice">
          还没填 Kimi Code 密钥。填入后即可运行 PDF 与文字的 Agent 自动提炼质检。
          <button type="button" className="btn btn-sm" style={{ marginLeft: 10 }} onClick={onGoSettings}>
            去设置填写
          </button>
        </div>
      )}

      <div className="panel">
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 110px', gap: 12 }}>
          <div className="field">
            <label>目标卡组（.md 文件名）</label>
            <input
              className="input"
              list="deck-opts"
              value={targetDeckId}
              onChange={(e) => setTargetDeckId(e.target.value)}
              placeholder="例如 anki/AI产品经理/AI基础"
            />
            <datalist id="deck-opts">
              {decks.map((d) => (
                <option key={d.deckId} value={d.deckId}>
                  {d.deckName}
                </option>
              ))}
            </datalist>
          </div>
          <div className="field">
            <label>来源标注（可选）</label>
            <input
              className="input"
              value={source}
              onChange={(e) => setSource(e.target.value)}
              placeholder="如：Raft 论文 §5.2"
            />
          </div>
          <div className="field">
            <label>最多提炼</label>
            <select
              className="select"
              value={maxCards}
              onChange={(e) => setMaxCards(Number(e.target.value))}
            >
              <option value={4}>4 张</option>
              <option value={6}>6 张</option>
              <option value={10}>10 张</option>
            </select>
          </div>
        </div>

        <div className="field">
          <label>制卡原则路由</label>
          <div className="btn-row">
            <div className="seg-tabs" style={{ flexWrap: 'wrap' }}>
              {[
                ['auto', '按卡组自动识别'],
                ['concept', '概念单点 (叶峻峣/Matuschak)'],
                ['language', '语言原句 (Sentence Mining)'],
                ...pluginProfiles.map((pr) => [pr.id, `${pr.label} (扩展)`] as [string, string]),
              ].map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  className={`seg-tab${profile === id ? ' active' : ''}`}
                  onClick={() => setProfile(id)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="field">
          <label>从本机选择 PDF（Rust 本地提取文字）</label>
          <button type="button" className="drop-box" disabled={extracting} onClick={handlePickPdf}>
            <FileUp size={16} style={{ verticalAlign: -3, marginRight: 6 }} />
            {extracting ? (
              <span className="text-shimmer">正在提取 PDF 并运行制卡 Agent 质检…</span>
            ) : (
              '打开访达选择 PDF 文件'
            )}
          </button>
        </div>

        <div className="field">
          <label>或者粘贴文章段落 / 笔记 / 对话记录</label>
          <textarea
            className="textarea"
            placeholder="把你想长期记住的知识点贴在这里…"
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </div>

        <div className="btn-row">
          <button
            type="button"
            className="squish-btn"
            disabled={mapping || extracting || !text.trim()}
            onClick={handlePreviewMap}
          >
            <Sparkles size={14} />
            {mapping ? '正在梳理脉络…' : '先理脉络（规则 1-3）'}
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            disabled={mapping || extracting || !text.trim()}
            onClick={() => handleExtractText(false)}
          >
            {extracting ? 'Agent 质检中…' : '我已读懂，直接出卡'}
          </button>
          {(mapping || extracting) && (
            <span className="text-shimmer">
              {mapping ? '提炼整体图景、前置基础词与核心节点…' : '查邻卡 → 生成 → 规则硬检 → 针对性自修…'}
            </span>
          )}
        </div>

        {materialMap && (
          <div className="agent-trace" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div>
              <div className="field-help" style={{ marginBottom: 4 }}>整体图景（先确认理解再制卡）</div>
              <div style={{ fontSize: 13.5, lineHeight: 1.6 }}>{materialMap.bigPicture}</div>
            </div>

            {materialMap.basics.length > 0 && (
              <div>
                <div className="field-help" style={{ marginBottom: 6 }}>
                  前置基础词（点击标记「不熟」，将优先补极简基础卡）
                </div>
                <div className="btn-row" style={{ flexWrap: 'wrap', gap: 6 }}>
                  {materialMap.basics.map((b) => {
                    const active = unfamiliarBasics.includes(b);
                    return (
                      <button
                        key={b}
                        type="button"
                        className={`btn btn-sm${active ? ' btn-ok' : ''}`}
                        onClick={() =>
                          setUnfamiliarBasics((prev) =>
                            prev.includes(b) ? prev.filter((x) => x !== b) : [...prev, b]
                          )
                        }
                      >
                        {active ? `不熟 · ${b}` : b}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {materialMap.nodes.length > 0 && (
              <div>
                <div className="field-help" style={{ marginBottom: 6 }}>
                  候选核心节点（取消勾选没懂或不值得长期记的节点）
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {materialMap.nodes.map((node) => {
                    const checked = selectedNodeIds.includes(node.id);
                    const kindLabel =
                      node.kind === 'mechanism'
                        ? '因果机制'
                        : node.kind === 'sequence'
                          ? '顺序流程'
                          : '关键事实';
                    return (
                      <label
                        key={node.id}
                        style={{
                          display: 'flex',
                          alignItems: 'flex-start',
                          gap: 8,
                          cursor: 'pointer',
                          fontSize: 13,
                        }}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          style={{ marginTop: 3 }}
                          onChange={() =>
                            setSelectedNodeIds((prev) =>
                              prev.includes(node.id)
                                ? prev.filter((id) => id !== node.id)
                                : [...prev, node.id]
                            )
                          }
                        />
                        <span>
                          <span className="pill" style={{ marginRight: 6 }}>{kindLabel}</span>
                          <strong>{node.title}</strong>
                          <span className="field-help" style={{ marginLeft: 6 }}>{node.summary}</span>
                        </span>
                      </label>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="btn-row" style={{ justifyContent: 'space-between' }}>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => setMaterialMap(null)}
              >
                收起脉络
              </button>
              <button
                type="button"
                className="squish-btn"
                disabled={extracting || (selectedNodeIds.length === 0 && unfamiliarBasics.length === 0)}
                onClick={() => handleExtractText(true)}
              >
                <Sparkles size={14} />
                {extracting
                  ? 'Agent 质检中…'
                  : `仅对已选 ${selectedNodeIds.length} 个节点生成草稿`}
              </button>
            </div>
          </div>
        )}

        {lastRun && (
          <div className="agent-trace">
            <div className="btn-row" style={{ justifyContent: 'space-between' }}>
              <span>
                最近一轮: <strong>{lastRun.profile === 'language' ? '语言原句模式' : '概念单点模式'}</strong> ·
                调用 {lastRun.callsUsed} 次 · 检索邻卡 {lastRun.neighborsChecked} 张 · 自动自修 {lastRun.repairedCount} 张
              </span>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => setShowTrace((v) => !v)}
              >
                {showTrace ? '收起轨迹' : '查看 Agent 轨迹'}
              </button>
            </div>
            {showTrace && (
              <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 4 }}>
                {lastRun.trace.map((t, i) => (
                  <div key={i} className="field-help">
                    <code>R{t.round} · {t.action}</code> {t.summary}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      <div className="section-bar">
        <span>待审草稿箱（{drafts.length}）</span>
      </div>

      {drafts.length === 0 ? (
        <div className="panel empty-box">
          <h3>草稿箱是空的</h3>
          <p>选一份 PDF、贴一段文章，或点右上角做一张截图遮挡卡。</p>
        </div>
      ) : (
        <div className="card-stack">
          {drafts.map((d) => {
            const ed = edits[d.id] ?? {
              question: d.question,
              answer: d.answer,
              hint: d.hint,
              deckId: d.deckId,
              rawCloze: d.rawCloze ?? '',
            };
            const setField = (k: keyof typeof ed, v: string) =>
              setEdits((prev) => ({ ...prev, [d.id]: { ...ed, [k]: v } }));

            return (
              <div key={d.id} className="card-row">
                <div className="rationale-line">
                  <span className="pill">{d.kind === 'cloze' ? '完形填空' : '单点问答'}</span>
                  <span className="pill">{d.profile === 'language' ? '原句挖掘' : '单点概念'}</span>
                  {d.volatile && (
                    <span className="pill warn">易过时 · {d.stampedAt || '待标期'}</span>
                  )}
                  {d.dependsOnDrafts && d.dependsOnDrafts.length > 0 && (
                    <span className="pill">依赖前置 {d.dependsOnDrafts.length} 张</span>
                  )}
                  {d.rationale && <span>制卡意图：{d.rationale}</span>}
                </div>

                {d.duplicateReason && (
                  <div className="notice" style={{ marginBottom: 4 }}>
                    邻卡提醒：{d.duplicateReason}
                  </div>
                )}

                {d.lintNotes.length > 0 && (
                  <div className="btn-row" style={{ gap: 6 }}>
                    {d.lintNotes.map((n, idx) => (
                      <span
                        key={idx}
                        className={`pill${n.severity === 'error' ? ' leech' : ' warn'}`}
                        title={n.code}
                      >
                        {n.message}
                      </span>
                    ))}
                  </div>
                )}

                {d.kind === 'cloze' ? (
                  <div className="field" style={{ marginBottom: 6 }}>
                    <label>完形原句（用 [目标|提示] 标出挖空）</label>
                    <textarea
                      className="textarea"
                      style={{ minHeight: 62 }}
                      value={ed.rawCloze}
                      onChange={(e) => setField('rawCloze', e.target.value)}
                    />
                  </div>
                ) : (
                  <>
                    <div className="field" style={{ marginBottom: 6 }}>
                      <label>问题</label>
                      <input
                        className="input"
                        value={ed.question}
                        onChange={(e) => setField('question', e.target.value)}
                      />
                    </div>
                    <div className="field" style={{ marginBottom: 6 }}>
                      <label>答案</label>
                      <textarea
                        className="textarea"
                        style={{ minHeight: 62 }}
                        value={ed.answer}
                        onChange={(e) => setField('answer', e.target.value)}
                      />
                    </div>
                  </>
                )}
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 180px', gap: 10 }}>
                  <input
                    className="input"
                    placeholder="记忆提示（可选）"
                    value={ed.hint}
                    onChange={(e) => setField('hint', e.target.value)}
                  />
                  <input
                    className="input"
                    placeholder="目标卡组"
                    value={ed.deckId}
                    onChange={(e) => setField('deckId', e.target.value)}
                  />
                </div>
                <div className="btn-row" style={{ justifyContent: 'space-between', marginTop: 4 }}>
                  <span className="field-help">来源：{d.source}</span>
                  <div className="btn-row">
                    <button
                      type="button"
                      className="btn btn-sm btn-danger"
                      disabled={acceptingId === d.id}
                      onClick={() => handleDiscard(d.id)}
                    >
                      <Trash2 size={13} />
                      丢弃
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-ok"
                      disabled={acceptingId === d.id}
                      onClick={() => handleAccept(d.id)}
                    >
                      <Check size={13} />
                      {acceptingId === d.id ? '写入中…' : '保留入库'}
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <OcclusionModal
        open={occlusionOpen}
        decks={decks}
        defaultDeckId={targetDeckId}
        onClose={() => setOcclusionOpen(false)}
        onCreated={onDataChanged}
        onToast={onToast}
      />
    </div>
  );
}
