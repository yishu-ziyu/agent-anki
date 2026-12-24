import { useEffect, useReducer, useRef } from 'react';
import { advance, startRound } from '../pagePractice.js';
import type { CardWithState } from '../types.js';
import { MarkdownText } from './MarkdownText.js';

export function PagePractice({ page, cards, onClose }: {
  page: number;
  cards: CardWithState[];
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [round, act] = useReducer(advance<CardWithState>, cards, startRound<CardWithState>);
  const { index, revealed, missed } = round;
  const card = round.cards[index];
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  useEffect(() => {
    const el = dialog.current!;
    el.scrollTop = 0;
    el.querySelector<HTMLButtonElement>('.squish-btn')?.focus({ preventScroll: true });
  }, [round]);
  return (
    <dialog ref={dialog} className="page-practice" aria-label="本页自测" onCancel={onClose}>
      <header>
        <span>第 {page} 页 · 自测{card && ` ${index + 1} / ${round.cards.length}`}</span>
        <button type="button" className="btn btn-ghost" onClick={onClose}>回到讲义</button>
      </header>
      {card ? (
        <div className="study-column">
          <MarkdownText text={card.question} className="study-question" occlusion={card.meta?.io} revealed={revealed} cardKey={card.id} />
          {revealed && <>
            <div className="study-divider" />
            <MarkdownText text={card.answer} className="study-answer" occlusion={card.meta?.io} revealed cardKey={card.id + '-answer'} />
          </>}
          <div className="btn-row">
            {revealed ? <>
              <button type="button" className="btn" onClick={() => act('miss')}>没想起</button>
              <button type="button" className="squish-btn" onClick={() => act('know')}>想起来了</button>
            </> : <button type="button" className="squish-btn" onClick={() => act('show')}>显示答案</button>}
          </div>
        </div>
      ) : (
        <div className="study-column">
          <h2>{missed.length ? `这轮有 ${missed.length} 张没想起` : '这一轮都想起来了'}</h2>
          {missed.length > 0
            ? <button type="button" className="squish-btn" onClick={() => act('retry')}>只练没想起的 {missed.length} 张</button>
            : <button type="button" className="squish-btn" onClick={onClose}>完成</button>}
        </div>
      )}
      <small>自测不改变复习时间。</small>
    </dialog>
  );
}
