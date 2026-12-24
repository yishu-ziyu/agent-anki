interface Heard {
  results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }>;
}
interface Recogniser {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((e: Heard) => void) | null;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  start(): void;
  abort(): void;
}

const Engine = (window as unknown as { webkitSpeechRecognition?: new () => Recogniser }).webkitSpeechRecognition;

export const canListen = !!Engine;

const REFUSED = ['not-allowed', 'service-not-allowed', 'audio-capture', 'language-not-supported'];

/**
 * Listen until `stop`. The system ends a session by itself after a pause or about a minute,
 * so a new one starts each time; `onWords` gets all the words of the current session.
 */
export function listen(
  lang: string,
  on: { start: () => void; words: (session: string) => void; next: () => void; refused: () => void }
) {
  let live = true;
  let skip = 0;
  let count = 0;
  let quick = 0;
  let began = 0;
  const engine = new Engine!();
  engine.lang = lang;
  engine.continuous = true;
  engine.interimResults = true;
  engine.onstart = () => {
    began = Date.now();
    if (live) on.start();
  };
  engine.onresult = ({ results }) => {
    count = results.length;
    if (live) on.words(Array.from(results).slice(skip).map((r) => r[0].transcript).join(''));
  };
  engine.onerror = ({ error }) => {
    if (!REFUSED.includes(error) || !live) return;
    live = false;
    on.refused();
  };
  engine.onend = () => {
    if (!live) return;
    skip = count = 0;
    quick = Date.now() - began < 400 ? quick + 1 : 0;
    if (quick > 3) {
      live = false;
      return on.refused();
    }
    on.next();
    engine.start();
  };
  engine.start();
  return {
    /** Forget what was heard so far, because the learner has just edited it by hand. */
    forget: () => void (skip = count),
    stop() {
      live = false;
      engine.abort();
    },
  };
}
