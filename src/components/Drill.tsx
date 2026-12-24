import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { plainlyRight, WEIGHTS, type Step } from '../drill.js';
import { ipc } from '../ipc.js';
import { CJK, type Box, type Span } from '../lectureText.js';
import { canListen, listen } from '../listen.js';
import type { DrillVerdict } from '../types.js';

export type StepState = 'hidden' | 'now' | 'right' | 'wrong';

/** What the page shows while it is practised. */
export interface DrillCover {
  spans: { span: Span; state: StepState }[];
  pictures: { box: Box; state: StepState }[];
  /** On the heaviest weight the text is put away and only these stay. */
  questions: { ask: string; state: StepState; source: string }[];
}

interface DrillProps {
  weight: number;
  steps: Step[];
  onCover: (cover: DrillCover) => void;
  onWeight: (weight: number) => void;
  /** Called once for each step, as soon as it is judged. */
  onAnswer: (step: Step, right: boolean) => void;
  onDone: () => void;
}

/** After this much quiet the spoken answer is taken as finished. */
const QUIET_MS = 1500;
const NEXT_MS = 1300;
const JUDGE_MS = 15_000;

const late = (ms: number) => new Promise<never>((_, no) => window.setTimeout(() => no(new Error('late')), ms));

type Answer = { said: string } & ({ state: 'checking' } | { state: 'unsure' } | ({ state: 'judged' } & DrillVerdict));

/** The right-hand column while a page is practised: one thing to answer at a time. */
export function Drill({ weight, steps, onCover, onWeight, onAnswer, onDone }: DrillProps) {
  const [at, setAt] = useState(0);
  const [marks, setMarks] = useState<boolean[]>([]);
  const [said, setSaid] = useState('');
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [mic, setMic] = useState<'off' | 'opening' | 'on'>('off');
  const [micWorks, setMicWorks] = useState(canListen);
  const box = useRef<HTMLTextAreaElement | null>(null);
  const ear = useRef<ReturnType<typeof listen> | null>(null);
  const live = useRef(true);
  const step = steps[at];
  const right = answer?.state === 'judged' ? answer.right : null;

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      ear.current?.stop();
    };
  }, []);

  const tell = useRef(onAnswer);
  tell.current = onAnswer;
  useEffect(() => {
    if (right !== null) tell.current(step, right);
  }, [step, right]);

  // Before the page is painted, or the answers would show for a moment.
  useLayoutEffect(() => {
    const stateOf = (i: number): StepState => {
      const mark = i === at && right !== null ? right : marks[i];
      return mark === undefined ? (i === at ? 'now' : 'hidden') : mark ? 'right' : 'wrong';
    };
    onCover({
      spans: steps.flatMap((s, i) =>
        s.hide.map((span, k) => {
          const state = stateOf(i);
          return { span, state: k && state === 'now' ? 'hidden' : state };
        })
      ),
      // Two words of one sentence share its formula, which shows once both are answered.
      pictures: [...new Set(steps.flatMap((s) => s.picture ?? []))].map((box) => {
        const states = steps.flatMap((s, i) => (s.picture === box ? [stateOf(i)] : []));
        return { box, state: states.some((s) => s === 'now' || s === 'hidden') ? 'hidden' : 'right' };
      }),
      questions: steps
        .map((s, i) => ({ ask: s.ask, state: stateOf(i), source: s.lines.map((l) => l.text).join(' ') }))
        .filter((q) => q.ask),
    });
  }, [steps, at, marks, right, onCover]);

  const check = useCallback(
    async (text: string) => {
      const words = text.trim();
      if (!words || answer) return;
      if (plainlyRight(step, words)) return setAnswer({ said: words, state: 'judged', right: true, why: '' });
      setAnswer({ said: words, state: 'checking' });
      const source = step.lines.map((l) => l.text).join('\n');
      try {
        const verdict = await Promise.race([ipc.judgeDrill(step, source, words), late(JUDGE_MS)]);
        if (live.current) setAnswer({ said: words, state: 'judged', ...verdict });
      } catch {
        if (live.current) setAnswer({ said: words, state: 'unsure' });
      }
    },
    [step, answer]
  );

  const next = useCallback(() => {
    if (right === null) return;
    const all = [...marks, right];
    if (all.length === steps.length) return onDone();
    setMarks(all);
    setAt(all.length);
    setAnswer(null);
    setSaid('');
    ear.current?.forget();
  }, [marks, right, steps.length, onDone]);

  const quick = right === true && !step.ask;
  useEffect(() => {
    if (!quick) return;
    const timer = window.setTimeout(next, NEXT_MS);
    return () => window.clearTimeout(timer);
  }, [quick, next]);

  const go = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (right !== null) go.current?.focus();
    else if (!answer && mic === 'off') box.current?.focus();
  }, [right, answer, mic, at]);

  // Enter goes on wherever the focus is, so that a click on the page does not stop the round.
  useEffect(() => {
    if (right === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' || e.repeat) return;
      e.preventDefault();
      next();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [right, next]);

  const hears = useRef(check);
  hears.current = check;
  useEffect(() => {
    if (mic !== 'on' || !said.trim() || answer) return;
    const timer = window.setTimeout(() => void hears.current(said), QUIET_MS);
    return () => window.clearTimeout(timer);
  }, [mic, said, answer]);

  const taking = useRef(true);
  taking.current = !answer;
  const speak = () => {
    setMic('opening');
    const refused = () => {
      ear.current = null;
      setMicWorks(false);
      setMic('off');
    };
    try {
      ear.current = listen(CJK.test(step.lines[0].text) ? 'zh-CN' : 'en-US', {
        start: () => setMic('on'),
        words: (session) => taking.current && setSaid(session),
        next: () => {},
        refused,
      });
    } catch {
      refused();
    }
  };
  const quiet = () => {
    ear.current?.stop();
    ear.current = null;
    setMic('off');
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void check(said);
  };

  const [before, after] = step.shown.split('____');
  return (
    <div className="drill">
      <WeightPicker weight={weight} onWeight={onWeight} />
      <p className="drill-does">{WEIGHTS[weight].does}</p>
      <div className="drill-steps" role="img" aria-label={`第 ${at + 1} 处，共 ${steps.length} 处`}>
        {steps.map((_, i) => {
          const mark = i === at && right !== null ? right : marks[i];
          return <i key={i} className={mark === undefined ? (i === at ? 'now' : '') : mark ? 'right' : 'wrong'} />;
        })}
      </div>
      {step.ask && <p className="drill-ask">{step.ask}</p>}

      {!answer && (
        <form onSubmit={submit}>
          <textarea
            ref={box}
            key={at}
            rows={step.ask ? 5 : 2}
            aria-label={step.ask || `${before}……${after}`}
            placeholder={mic === 'on' ? '说吧，停下来就算答完' : weight === 0 ? '盖住的是什么？' : weight === 1 ? '后半句是什么？' : '像讲给同学听那样说'}
            value={said}
            spellCheck={false}
            onChange={(e) => {
              ear.current?.forget();
              setSaid(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
              e.preventDefault();
              void check(said);
            }}
          />
          <div className="drill-row">
            <button type="submit" className="squish-btn" disabled={!said.trim()}>答好了</button>
            <button type="button" className="recite-btn" onClick={() => setAnswer({ said: '', state: 'judged', right: false, why: '' })}>
              想不起来
            </button>
            {micWorks && (
              <button type="button" className={`recite-btn${mic === 'on' ? ' on' : ''}`} onClick={mic === 'off' ? speak : quiet}>
                {mic === 'off' ? '用嘴说' : mic === 'opening' ? '正在打开…' : '改打字'}
              </button>
            )}
          </div>
        </form>
      )}

      {answer && (
        <div className="drill-answer" role="status">
          {answer.said && (
            <>
              <small>你说的</small>
              <p>{answer.said}</p>
            </>
          )}
          {answer.state === 'checking' && <p className="text-shimmer">正在对照原文…</p>}
          {answer.state !== 'checking' && (
            <>
              {answer.state === 'judged' && answer.said && (
                <p className={`drill-verdict ${answer.right ? 'right' : 'wrong'}`}>{answer.right ? '对了' : answer.why || '没答对'}</p>
              )}
              <small>原文</small>
              {step.ask ? step.lines.map((l) => <p key={l.span.from}>{l.text}</p>) : <p>{before}<b>{step.hidden}</b>{after}</p>}
              {answer.state === 'unsure' && (
                <>
                  <p>AI 没有回话。你对照一下，算答对吗？</p>
                  <div className="drill-row">
                    <button type="button" className="recite-btn" onClick={() => setAnswer({ said: answer.said, state: 'judged', right: true, why: '' })}>答对了</button>
                    <button type="button" className="recite-btn" onClick={() => setAnswer({ said: answer.said, state: 'judged', right: false, why: '' })}>没答对</button>
                  </div>
                </>
              )}
              {answer.state === 'judged' && !quick && (
                <button ref={go} type="button" className="squish-btn tray-start" onClick={next}>
                  {at + 1 < steps.length ? (step.ask ? '下一问' : '下一处') : '看结果'}
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

export function WeightPicker({ weight, onWeight }: { weight: number; onWeight: (weight: number) => void }) {
  return (
    <div className="drill-weights" role="radiogroup" aria-label="练到哪一档">
      {WEIGHTS.map((w, i) => (
        <button key={w.name} type="button" role="radio" aria-checked={i === weight} onClick={() => i !== weight && onWeight(i)}>
          {w.name}
        </button>
      ))}
    </div>
  );
}
