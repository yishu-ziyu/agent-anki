import { useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { makePackage } from '../ankiPackage.js';
import type { CardWithState } from '../types.js';

export function ExportLecture({ title, cards, notify }: {
  title: string; cards: CardWithState[]; notify: (message: string, error?: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deck, setDeck] = useState(title.replace(/[:/\\]+/g,' - '));
  async function save() {
    const name = deck.trim();
    if (name.split('::').some(s => !s.trim() || /[:\x00-\x1f]/.test(s))) {
      notify('请填写牌组名，子牌组用两个英文冒号分隔。', true);
      return;
    }
    setSaving(true);
    try {
      const data = await makePackage(name, cards);
      if (await invoke<boolean>('save_anki_package', data)) {
        setOpen(false);
        notify('已保存 ' + cards.length + ' 张卡。用 Anki 打开 .apkg 文件即可导入。');
      }
    } catch (e) { notify('导出失败 · ' + String(e), true); }
    finally { setSaving(false); }
  }
  if (!cards.length) return null;
  return <div className="lecture-export">
    <button type="button" className="btn btn-sm btn-ghost" aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? '收起导出' : '导出到 Anki · ' + cards.length + ' 张'}
    </button>
    {open && <div className="export-options">
      <label>原版 Anki 牌组名
        <input className="input" value={deck} disabled={saving} onChange={e => setDeck(e.target.value)} />
      </label>
      <p>填已有牌组名，或用「备考::数学」新建子牌组。保存后用 Anki 打开卡包。</p>
      <p>包含本讲义已做好的卡片、裁图和来源。默认导入只添新卡，已有卡片与复习进度各自保留。</p>
      <button type="button" className="btn btn-sm" disabled={saving || !deck.trim()} onClick={save}>
        {saving ? '正在导出…' : '保存 ' + cards.length + ' 张为 .apkg'}
      </button>
    </div>}
  </div>;
}
