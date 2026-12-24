import { useRef, useState, type ClipboardEvent, type ReactNode } from 'react';
import { ImagePlus, Volume2, X } from '../icons.js';
import { ipc } from '../ipc.js';
import { normalizeMediaUrl } from './MarkdownText.js';

type Side = 'front' | 'back';
type Attachment = { kind: 'image' | 'audio'; name: string; uri: string };
type Face = { text: string; attachments: Attachment[] };
const emptyFace = (): Face => ({ text: '', attachments: [] });

function content(face: Face) {
  return [
    face.text.trim(),
    ...face.attachments.map((a) => a.kind === 'image' ? `![配图](${a.uri})` : `[音频: ${a.name}]`),
  ].filter(Boolean).join('\n');
}

interface Props {
  children: ReactNode;
  deckId: string;
  deckName: string;
  onSaved: (deck: string) => void;
  onCloze: () => void;
  onDataChanged: () => Promise<unknown>;
  onToast: (msg: string, isErr?: boolean) => void;
}

export function QuestionForm({ children, deckId, deckName, onSaved, onCloze, onDataChanged, onToast }: Props) {
  const [faces, setFaces] = useState(() => ({ front: emptyFace(), back: emptyFace() }));
  const [side, setSide] = useState<Side>('front');
  const [hint, setHint] = useState('');
  const [showHint, setShowHint] = useState(false);
  const [busy, setBusy] = useState<'saving' | 'adding' | null>(null);
  const front = useRef<HTMLTextAreaElement>(null);
  const back = useRef<HTMLTextAreaElement>(null);
  const canSave = !!deckId && !!content(faces.front) && !!content(faces.back) && !busy;

  function update(target: Side, change: (face: Face) => Face) {
    setFaces((prev) => ({ ...prev, [target]: change(prev[target]) }));
  }

  async function attach(target: Side, kind: Attachment['kind'], file?: File) {
    if (busy) return;
    setBusy('adding');
    try {
      const media = await (file ? ipc.storeImageBytes(file) :
        kind === 'image' ? ipc.pickAndStoreImage() : ipc.pickAndStoreAudio());
      if (!media) return;
      const item = { kind, uri: media.uri, name: media.fileName };
      update(target, (face) => ({ ...face, attachments: [...face.attachments, item] }));
      (target === 'front' ? front : back).current?.focus();
    } catch (err) {
      onToast(String(err), true);
    } finally {
      setBusy(null);
    }
  }

  function paste(e: ClipboardEvent<HTMLTextAreaElement>, target: Side) {
    const image = Array.from(e.clipboardData.files).find((f) => f.type.startsWith('image/'));
    if (!image) return;
    e.preventDefault();
    void attach(target, 'image', image);
  }

  async function save() {
    if (!canSave) return;
    setBusy('saving');
    try {
      const card = await ipc.addCard({ deckId, deckTitle: deckName, question: content(faces.front), answer: content(faces.back), hint: hint.trim() || undefined });
      onSaved(card.deckId);
      setFaces({ front: emptyFace(), back: emptyFace() });
      setHint('');
      setShowHint(false);
      setSide('front');
      onToast(`已存入「${deckName}」`);
      await onDataChanged();
    } catch (err) {
      onToast(String(err), true);
    } finally {
      setBusy(null);
      requestAnimationFrame(() => front.current?.focus());
    }
  }

  return (
    <form className="question-form" onSubmit={(e) => { e.preventDefault(); void save(); }}
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.nativeEvent.isComposing) {
          e.preventDefault();
          void save();
        }
      }}>
      <h1 className="page-title">做一张卡</h1>
      {(['front', 'back'] as const).map((target) => {
        const first = target === 'front';
        const face = faces[target];
        return (
          <div className="question-face" key={target}>
            <label htmlFor={target}>{first ? '正面' : '背面'}</label>
            <div className="face-editor">
              <textarea id={target} ref={first ? front : back} rows={3} autoFocus={first}
                placeholder={first ? '你想考自己什么？' : '写下答案……'}
                value={face.text} disabled={busy === 'saving'}
                onFocus={() => setSide(target)} onPaste={(e) => paste(e, target)}
                onChange={(e) => {
                  const text = e.currentTarget.value;
                  update(target, (f) => ({ ...f, text }));
                }} />
              {face.attachments.map((a, index) => (
                <span className="face-media" key={index}>
                  {a.kind === 'image' ? <img src={normalizeMediaUrl(a.uri)} alt="配图" /> : <audio controls src={normalizeMediaUrl(a.uri)} />}
                  <button type="button" className="icon-btn" aria-label="移除附件" disabled={!!busy}
                    onClick={() => update(target, (f) => ({ ...f, attachments: f.attachments.filter((_, i) => i !== index) }))}>
                    <X size={14} />
                  </button>
                </span>
              ))}
            </div>
          </div>
        );
      })}
      <div className="face-tools">
        <button type="button" disabled={!!busy} onClick={() => void attach(side, 'image')}><ImagePlus size={17} />图片</button>
        <button type="button" disabled={!!busy} onClick={() => void attach(side, 'audio')}><Volume2 size={17} />音频</button>
        <button type="button" disabled={!!busy} onClick={onCloze}><span aria-hidden="true">[  ]</span>挖空</button>
        <button type="button" aria-expanded={showHint} onClick={() => setShowHint(!showHint)}>{showHint ? '收起提示' : '提示'}</button>
        <small>添加到{side === 'front' ? '正面' : '背面'}</small>
      </div>
      {showHint && <input className="input" aria-label="记忆提示" placeholder="记忆提示（可选）" value={hint} disabled={busy === 'saving'} onChange={(e) => setHint(e.target.value)} />}
      <footer>
        {children}
        <button className="squish-btn" type="submit" disabled={!canSave} title="保存（⌘ Enter）">{busy === 'saving' ? '保存中…' : '保存'}</button>
      </footer>
    </form>
  );
}
