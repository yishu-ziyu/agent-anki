import { useRef, useState, type ClipboardEvent, type PointerEvent } from 'react';
import { ImagePlus, Layers, Trash2, X } from '../icons.js';
import type { DeckSummary, OcclusionMask, StoredMediaRef } from '../types.js';
import { ipc } from '../ipc.js';
import { normalizeMediaUrl } from './MarkdownText.js';

interface OcclusionModalProps {
  open: boolean;
  decks: DeckSummary[];
  defaultDeckId: string;
  onClose: () => void;
  onCreated: () => Promise<unknown>;
  onToast: (msg: string, isErr?: boolean) => void;
}

export function OcclusionModal({
  open,
  decks,
  defaultDeckId,
  onClose,
  onCreated,
  onToast,
}: OcclusionModalProps) {
  const [deckId, setDeckId] = useState(defaultDeckId || decks[0]?.deckId || 'inbox');
  const [promptPrefix, setPromptPrefix] = useState('请回忆图中遮挡区域的名称或核心机制：');
  const [source, setSource] = useState('');
  const [media, setMedia] = useState<StoredMediaRef | null>(null);
  const [naturalSize, setNaturalSize] = useState<[number, number]>([1000, 600]);
  const [masks, setMasks] = useState<OcclusionMask[]>([]);
  const [dragStart, setDragStart] = useState<[number, number] | null>(null);
  const [dragCurrent, setDragCurrent] = useState<[number, number] | null>(null);
  const [saving, setSaving] = useState(false);
  const stageRef = useRef<HTMLDivElement | null>(null);

  if (!open) return null;

  const loadStored = (stored: StoredMediaRef) => {
    setMedia(stored);
    if (stored.width > 0 && stored.height > 0) {
      setNaturalSize([stored.width, stored.height]);
    }
    setMasks([]);
  };

  const handlePickImage = async () => {
    try {
      const stored = await ipc.pickAndStoreImage();
      if (stored) loadStored(stored);
    } catch (err) {
      onToast(String(err), true);
    }
  };

  const handlePaste = async (e: ClipboardEvent) => {
    const items = Array.from(e.clipboardData.items);
    const imgItem = items.find((it) => it.type.startsWith('image/'));
    if (!imgItem) return;
    e.preventDefault();
    const file = imgItem.getAsFile();
    if (!file) return;
    try {
      const stored = await ipc.storeImageBytes(file);
      loadStored(stored);
      onToast('已粘贴原图并按 SHA-256 存入本地媒体库');
    } catch (err) {
      onToast(String(err), true);
    }
  };

  const toImageCoords = (e: PointerEvent<HTMLDivElement>): [number, number] => {
    const el = stageRef.current;
    if (!el) return [0, 0];
    const rect = el.getBoundingClientRect();
    const rx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const ry = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    return [Math.round(rx * naturalSize[0]), Math.round(ry * naturalSize[1])];
  };

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (!media) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const pt = toImageCoords(e);
    setDragStart(pt);
    setDragCurrent(pt);
  };

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!dragStart) return;
    setDragCurrent(toImageCoords(e));
  };

  const onPointerUp = () => {
    if (!dragStart || !dragCurrent) {
      setDragStart(null);
      setDragCurrent(null);
      return;
    }
    const x = Math.min(dragStart[0], dragCurrent[0]);
    const y = Math.min(dragStart[1], dragCurrent[1]);
    const w = Math.abs(dragCurrent[0] - dragStart[0]);
    const h = Math.abs(dragCurrent[1] - dragStart[1]);
    setDragStart(null);
    setDragCurrent(null);
    if (w >= 14 && h >= 12) {
      const id = `r${masks.length + 1}`;
      setMasks((prev) => [...prev, { id, rect: [x, y, w, h], label: '' }]);
    }
  };

  const handleSave = async () => {
    if (!media || masks.length === 0 || saving) return;
    setSaving(true);
    try {
      const created = await ipc.addOcclusionCards({
        deckId: deckId.trim() || 'inbox',
        imageFile: media.fileName,
        imageSize: naturalSize,
        promptPrefix,
        source: source.trim() || undefined,
        masks,
      });
      await onCreated();
      onToast(`已生成 ${created.length} 张图像遮挡卡并写入 ${deckId}.md`);
      setMedia(null);
      setMasks([]);
      onClose();
    } catch (err) {
      onToast(String(err), true);
    } finally {
      setSaving(false);
    }
  };

  const previewRect =
    dragStart && dragCurrent
      ? [
          Math.min(dragStart[0], dragCurrent[0]),
          Math.min(dragStart[1], dragCurrent[1]),
          Math.abs(dragCurrent[0] - dragStart[0]),
          Math.abs(dragCurrent[1] - dragStart[1]),
        ]
      : null;

  return (
    <div className="sheet-backdrop" onClick={onClose} onPaste={handlePaste}>
      <div
        className="sheet-card"
        style={{ maxWidth: 820 }}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="截图与图像遮挡制卡"
      >
        <div className="tutor-head">
          <span>
            <Layers size={14} style={{ verticalAlign: -2, marginRight: 6 }} />
            截图与图像遮挡制卡（支持 ⌘V 直接粘贴截图）
          </span>
          <button type="button" className="icon-btn" aria-label="关闭" onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        <div style={{ padding: '16px 18px 18px', maxHeight: '80vh', overflowY: 'auto' }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div className="field">
              <label>存入卡组</label>
              <input
                className="input"
                list="io-decks"
                value={deckId}
                onChange={(e) => setDeckId(e.target.value)}
              />
              <datalist id="io-decks">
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
                placeholder="如：Transformer 架构图 / 财报附注"
                value={source}
                onChange={(e) => setSource(e.target.value)}
              />
            </div>
          </div>

          <div className="field">
            <label>题面提示句</label>
            <input
              className="input"
              value={promptPrefix}
              onChange={(e) => setPromptPrefix(e.target.value)}
            />
          </div>

          {!media ? (
            <button type="button" className="drop-box" onClick={handlePickImage}>
              <ImagePlus size={18} style={{ verticalAlign: -4, marginRight: 6 }} />
              点击选择架构图 / 截图，或直接按 ⌘V 粘贴剪贴板截图
            </button>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div className="btn-row" style={{ justifyContent: 'space-between' }}>
                <span className="field-help">
                  在图上按住鼠标拖动框选遮挡区域（每个框自动生成 1 张独立原子卡）· 原图 {naturalSize[0]}×{naturalSize[1]}
                </span>
                <button type="button" className="btn btn-sm" onClick={handlePickImage}>
                  换一张图
                </button>
              </div>

              <div
                ref={stageRef}
                className="io-stage io-draw-surface"
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
              >
                <img
                  src={normalizeMediaUrl(media.uri)}
                  alt="遮挡编辑底图"
                  className="io-editor-img"
                  draggable={false}
                  onLoad={(e) => {
                    const img = e.currentTarget;
                    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                      setNaturalSize([img.naturalWidth, img.naturalHeight]);
                    }
                  }}
                />
                <svg
                  className="io-overlay"
                  viewBox={`0 0 ${naturalSize[0]} ${naturalSize[1]}`}
                  preserveAspectRatio="none"
                >
                  {masks.map((m, i) => (
                    <g key={m.id}>
                      <rect
                        x={m.rect[0]}
                        y={m.rect[1]}
                        width={m.rect[2]}
                        height={m.rect[3]}
                        rx={5}
                        className="io-rect target-hidden"
                      />
                      <text
                        x={m.rect[0] + m.rect[2] / 2}
                        y={m.rect[1] + m.rect[3] / 2}
                        textAnchor="middle"
                        dominantBaseline="central"
                        fontSize={Math.max(14, Math.min(m.rect[2], m.rect[3]) * 0.42)}
                        className="io-qmark"
                      >
                        {i + 1}
                      </text>
                    </g>
                  ))}
                  {previewRect && (
                    <rect
                      x={previewRect[0]}
                      y={previewRect[1]}
                      width={previewRect[2]}
                      height={previewRect[3]}
                      rx={4}
                      className="io-rect target-revealed"
                    />
                  )}
                </svg>
              </div>

              {masks.length > 0 && (
                <div className="card-stack">
                  {masks.map((m, idx) => (
                    <div
                      key={m.id}
                      style={{ display: 'grid', gridTemplateColumns: '48px 1fr auto', gap: 8, alignItems: 'center' }}
                    >
                      <span className="pill">框 #{idx + 1}</span>
                      <input
                        className="input"
                        placeholder={`框 #${idx + 1} 对应的答案文字（可选，翻面时同步显示）`}
                        value={m.label ?? ''}
                        onChange={(e) => {
                          const val = e.target.value;
                          setMasks((prev) =>
                            prev.map((item) => (item.id === m.id ? { ...item, label: val } : item))
                          );
                        }}
                      />
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label="删除遮挡框"
                        onClick={() => setMasks((prev) => prev.filter((item) => item.id !== m.id))}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          <div className="btn-row" style={{ justifyContent: 'flex-end', marginTop: 16 }}>
            <button type="button" className="btn" onClick={onClose}>
              取消
            </button>
            <button
              type="button"
              className="squish-btn"
              disabled={!media || masks.length === 0 || saving}
              onClick={handleSave}
            >
              {saving ? '正在写入…' : `生成 ${masks.length} 张遮挡卡`}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
