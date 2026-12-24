import { useCallback, useEffect, useRef, useState } from 'react';
import { ipc } from '../ipc.js';
import { CJK, type PageText } from '../lectureText.js';
import { canListen, listen } from '../listen.js';
import { endOfWords, heard, lengthSaid, type Line } from '../recite.js';
import type { RecitalVerdict } from '../types.js';

export interface CoverLine extends Line {
  said: boolean;
  /** How many characters were given away because the learner got stuck. */
  shown: number;
}

export interface RecitalPage {
  page: number;
  text: PageText;
  lines: Line[];
}

export interface RecitalResult {
  missed: Line[];
  /** How many of the missed ones were said the wrong way round. */
  wrong: number;
  /** How many were said only after a character was shown. */
  helped: number;
}

interface RecitalProps {
  recital: RecitalPage;
  hasKimiKey: boolean;
  onCover: (lines: CoverLine[]) => void;
  onDone: (result: RecitalResult) => void;
  onToast: (msg: string, isErr?: boolean) => void;
}

const STUCK_MS = 5000;
const MAX_SHOWN = 3;
/** A shorter pause than this is only a breath. */
const PAUSE_MS = 1200;
const NEW_LETTERS = 6;
const JUDGE_MS = 15_000;

const late = (ms: number) => new Promise<never>((_, no) => window.setTimeout(() => no(new Error('late')), ms));

/** The right-hand column while a page is covered: listens or takes typing, and decides what was said. */
export function Recital({ recital, hasKimiKey, onCover, onDone, onToast }: RecitalProps) {
  const { lines } = recital;
  const [said, setSaid] = useState('');
  const [mic, setMic] = useState<'off' | 'opening' | 'on'>(canListen ? 'opening' : 'off');
  const [micWorks, setMicWorks] = useState(canListen);
  const [judging, setJudging] = useState(false);
  const box = useRef<HTMLTextAreaElement | null>(null);
  const ear = useRef<ReturnType<typeof listen> | null>(null);
  const now = useRef({
    said: '',
    /** What was there before the current listening session. */
    before: '',
    lines: lines.map((l): CoverLine & { hintedAt: number } => ({ ...l, said: false, shown: 0, hintedAt: Infinity })),
    next: 0,
    last: Date.now(),
    judged: 0,
    waiting: canListen,
    over: false,
  });

  const show = useCallback(() => onCover(now.current.lines.map((l) => ({ ...l }))), [onCover]);

  const take = useCallback(
    (text: string) => {
      const s = now.current;
      if (s.over) return;
      if (text !== s.said) s.last = Date.now();
      s.said = text;
      setSaid(text);
      let changed = false;
      heard(lines.map((l) => l.text), text).forEach((yes, i) => {
        if (!yes || s.lines[i].said) return;
        s.lines[i].said = true;
        s.next = i + 1;
        changed = true;
      });
      if (changed) show();
    },
    [lines, show]
  );

  const judge = useCallback(
    async (which: number[]) => {
      const s = now.current;
      const words = s.said;
      const verdicts: RecitalVerdict[] = await Promise.race([
        ipc.judgeRecital(which.map((i) => lines[i].text), words),
        late(JUDGE_MS),
      ]);
      return verdicts.flatMap((v) => {
        const end = endOfWords(words, v.words);
        return end < 0 || which[v.line] === undefined ? [] : [{ line: which[v.line], result: v.result, end }];
      });
    },
    [lines]
  );

  const accept = (i: number, end: number) => {
    const line = now.current.lines[i];
    if (end <= line.hintedAt) line.shown = 0;
    line.said = true;
  };

  useEffect(() => {
    const s = now.current;
    show();
    const tick = window.setInterval(async () => {
      if (s.waiting || s.over) return;
      const idle = Date.now() - s.last;
      const open = s.lines.flatMap((l, i) => (l.said ? [] : [i]));
      if (!open.length) return;
      const letters = lengthSaid(s.said);
      if (hasKimiKey && idle > PAUSE_MS && letters - s.judged >= NEW_LETTERS) {
        s.judged = letters;
        s.waiting = true;
        const yes = (await judge(open).catch(() => [])).filter((v) => v.result === 'said');
        s.waiting = false;
        if (s.over) return;
        for (const v of yes) {
          accept(v.line, v.end);
          s.next = v.line + 1;
        }
        s.last = Math.max(s.last, Date.now() - STUCK_MS + 1500);
        if (yes.length) {
          s.last = Date.now();
          show();
        }
        return;
      }
      if (idle < STUCK_MS) return;
      const i = [...open.filter((n) => n >= s.next), ...open].find((n) => s.lines[n].shown < MAX_SHOWN);
      if (i === undefined) return;
      s.last = Date.now();
      if (!s.lines[i].shown) s.lines[i].hintedAt = letters;
      s.lines[i].shown++;
      show();
    }, 200);
    return () => {
      s.over = true;
      window.clearInterval(tick);
    };
  }, [hasKimiKey, judge, show]);

  const hear = useCallback(() => {
    const s = now.current;
    s.waiting = true;
    setMic('opening');
    s.before = s.said;
    const english = !lines.some((l) => CJK.test(l.text));
    const type = () => {
      ear.current = null;
      s.waiting = false;
      s.last = Date.now();
      setMic('off');
      box.current?.focus();
    };
    try {
      ear.current = listen(english ? 'en-US' : 'zh-CN', {
        start: () => {
          s.waiting = false;
          s.last = Date.now();
          setMic('on');
        },
        words: (session) => take(s.before + (s.before && session ? ' ' : '') + session),
        next: () => void (s.before = s.said),
        refused: () => {
          setMicWorks(false);
          type();
        },
      });
    } catch {
      setMicWorks(false);
      type();
    }
  }, [lines, take]);

  const quiet = () => {
    ear.current?.stop();
    ear.current = null;
    now.current.last = Date.now();
    setMic('off');
    box.current?.focus();
  };

  useEffect(() => {
    now.current.over = false;
    if (canListen) hear();
    else box.current?.focus();
    return () => ear.current?.stop();
  }, [hear]);

  const finish = async () => {
    const s = now.current;
    ear.current?.stop();
    s.over = true;
    let wrong = 0;
    if (hasKimiKey && lengthSaid(s.said) >= 4) {
      setJudging(true);
      try {
        for (const v of await judge(lines.map((_, i) => i))) {
          if (v.result === 'said') accept(v.line, v.end);
          else {
            s.lines[v.line].said = false;
            wrong++;
          }
        }
      } catch {
        onToast('AI 没有回话，这次只按原话对照。换了说法的句子可能算成漏了。', true);
      }
    }
    onDone({
      missed: lines.filter((_, i) => !s.lines[i].said || s.lines[i].shown > 0),
      wrong,
      helped: s.lines.filter((l) => l.said && l.shown > 0).length,
    });
  };

  return (
    <div className="recital">
      <button type="button" className="squish-btn tray-start" disabled={judging} onClick={() => void finish()}>
        {judging ? '正在对照…' : '背完了'}
      </button>
      <div className="recital-row">
        <span className={`recital-state${mic === 'on' ? ' on' : ''}`} role="status">
          {mic === 'on' ? '正在听你背' : mic === 'opening' ? '正在打开麦克风…' : '打字背'}
        </span>
        {micWorks && !judging && (
          <button type="button" className="recital-mic" onClick={mic === 'off' ? hear : quiet}>
            {mic === 'off' ? '开口背' : '改成打字'}
          </button>
        )}
      </div>
      <p className="recital-help">{hasKimiKey ? '背出一句，露出一句。意思对就算。' : '背出一句，露出一句。没接 AI，要和原话差不多才算。'}<br />停 5 秒，露一个字。</p>
      <textarea
        ref={box}
        aria-label="背出来的话"
        placeholder="在这里打字背"
        value={said}
        readOnly={judging}
        spellCheck={false}
        onKeyDown={() => void (now.current.last = Date.now())}
        onChange={(e) => {
          ear.current?.forget();
          now.current.before = e.target.value;
          take(e.target.value);
        }}
      />
    </div>
  );
}
