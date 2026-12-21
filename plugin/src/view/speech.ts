// Dictation with the browser's own speech recognition, on this computer only. Heresay never asks the
// browser to send audio to an online speech service: if on-device recognition isn't there, the mic stays off.

type Availability = 'available' | 'downloadable' | 'downloading' | 'unavailable';

interface Recognizer {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  processLocally?: boolean;
  onresult: ((e: { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}

interface RecognizerClass {
  new (): Recognizer;
  available?(o: { langs: string[]; processLocally: boolean }): Promise<Availability>;
  install?(o: { langs: string[]; processLocally: boolean }): Promise<boolean>;
}

function recognizerClass(): RecognizerClass | null {
  const g = globalThis as unknown as { SpeechRecognition?: RecognizerClass; webkitSpeechRecognition?: RecognizerClass };
  const SR = g.SpeechRecognition ?? g.webkitSpeechRecognition ?? null;
  return SR && typeof SR.available === 'function' ? SR : null;
}

/** Whether to show a mic button at all. Asking the browser what it can do waits for a click. */
export const dictationMaybe = recognizerClass() !== null;

export type DictationCheck = { ok: true; lang: string } | { ok: false; message: string };

/** Called on the mic click. May start a language-pack download, which the browser allows only after a click. */
export async function checkDictation(): Promise<DictationCheck> {
  const SR = recognizerClass();
  if (!SR) return { ok: false, message: 'This browser can\'t take dictation on your computer. Type your comment instead.' };
  const lang = navigator.language || 'en-US';
  let a: Availability;
  try { a = await SR.available!({ langs: [lang], processLocally: true }); } catch { a = 'unavailable'; }
  if (a === 'available') return { ok: true, lang };
  if (a === 'downloadable' && typeof SR.install === 'function') {
    try { void SR.install({ langs: [lang], processLocally: true }); } catch { /* the browser said no */ }
    return { ok: false, message: 'Your browser is downloading its speech pack. Try the mic again in a minute.' };
  }
  if (a === 'downloading') return { ok: false, message: 'Your browser is still downloading its speech pack. Try again in a minute.' };
  return { ok: false, message: 'Dictation on your computer isn\'t available here. Type your comment instead.' };
}

/** Start listening. Returns a stop function. Text arrives as it's heard. */
export function listen(lang: string, onText: (finalText: string, interim: string) => void, onStop: (problem?: string) => void): () => void {
  const SR = recognizerClass()!;
  const r = new SR();
  r.lang = lang;
  r.continuous = true;
  r.interimResults = true;
  r.processLocally = true;
  let heard = '';
  r.onresult = (e) => {
    let interim = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const res = e.results[i]!;
      const t = res[0]?.transcript ?? '';
      if (res.isFinal) heard += (heard && !heard.endsWith(' ') ? ' ' : '') + t.trim();
      else interim += t;
    }
    onText(heard, interim.trim());
  };
  let problem: string | undefined;
  r.onerror = (e) => {
    problem = e.error === 'not-allowed' ? 'The microphone is blocked for this screen.' : e.error === 'no-speech' ? undefined : 'Dictation stopped.';
  };
  r.onend = () => onStop(problem);
  r.start();
  return () => { try { r.stop(); } catch { /* already stopped */ } };
}
