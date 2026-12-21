// On-device speech in the browser (ARCH-2 §11): the browser's Speech. The only file that may name the browser's
// speech recogniser (scripts/check-forbidden.sh). Two rules hold for every recogniser:
//
//   1. It comes from localRecognizer(), which sets processLocally and refuses one that doesn't keep it. So speech is
//      turned into text on this computer or not at all: nothing ever retries without processLocally.
//   2. It starts only in listenOn(), on a live audio track Heresay already has (the recorder's, or a saved recording
//      played silently). start() without a track would open the default microphone by itself, a second microphone
//      the user didn't start, and it ignores Chromium's fake-device flags.
//
// Speech is an extra: when anything here fails, the note keeps its recording and the user types.
import type { SpeechStatus } from '../host.ts';
import type { AudioExt, Speech, SpeechResult } from './contracts.ts';
import { SPEECH_INSTALL_POLL_MS } from './names.ts';
import { SILENCE_DBFS, within } from './audio.ts';

const INSTALL_GIVE_UP_MS = 30 * 60_000;
const FINISH_WAIT_MS = 5000;
const MAX_RESTARTS = 20;          // a take's recogniser restarts after a long pause, but not without end
const FILE_LEAD_S = 0.3;          // a saved recording starts playing just after the recogniser
const FILE_TAIL_MS = 800;         // and the recogniser keeps listening a moment after it ends
/** Errors that mean this browser can't do speech on this computer. */
const FATAL = new Set(['network', 'service-not-allowed', 'language-not-supported']);

// ---------- The recogniser, as far as Heresay uses it ----------

interface Alternative { transcript: string }
interface ResultList { readonly length: number; [i: number]: { readonly length: number; [j: number]: Alternative } }
export interface Recognizer {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  processLocally: boolean;
  onresult: ((e: { results: ResultList }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(track: MediaStreamTrack): void;
  stop(): void;
  abort(): void;
}
interface LangOptions { langs: string[]; processLocally: boolean }
export interface RecognizerClass {
  new (): Recognizer;
  readonly prototype: object;
  available?(o: LangOptions): Promise<string>;
  install?(o: LangOptions): Promise<boolean>;
}

/** The parts of AudioContext transcribeFile uses. */
interface PlayBuffer { readonly duration: number; readonly sampleRate: number; getChannelData(c: number): Float32Array }
export interface FileContext {
  readonly currentTime: number;
  resume(): Promise<void>;
  close(): Promise<void>;
  decodeAudioData(data: ArrayBuffer): Promise<PlayBuffer>;
  createMediaStreamDestination(): { stream: MediaStream };
  createBufferSource(): {
    buffer: PlayBuffer | null;
    onended: (() => void) | null;
    connect(n: unknown): unknown;
    start(when?: number): void;
    stop(): void;
  };
}

export interface SpeechDeps {
  /** The browser's recogniser class; null: none. */
  recognizer?: RecognizerClass | null;
  /** The user's languages, best first (navigator.languages). */
  languages?: () => readonly string[];
  AudioContext?: (new () => FileContext) | null;
  now?: () => number;
}

/** Can this browser do speech on this computer at all? It needs processLocally and available(), which Chrome added
 *  after start(track); so a browser that passes also takes the track rule 2 relies on. */
export function usable(SR: RecognizerClass | null | undefined): SR is RecognizerClass & Required<Pick<RecognizerClass, 'available'>> {
  return !!SR && 'processLocally' in SR.prototype && typeof SR.available === 'function';
}

/** Rule 1: every recogniser is made here, and only stays on this computer. */
export function localRecognizer(SR: RecognizerClass, lang: string): Recognizer {
  const r = new SR();
  r.processLocally = true;
  if (r.processLocally !== true) throw new Error('E_UNSUPPORTED: this browser would send speech to a server');
  r.lang = lang;
  return r;
}

/** Rule 2: the only place a recogniser starts. */
export function listenOn(r: Recognizer, track: MediaStreamTrack | null | undefined): void {
  if (r.processLocally !== true) throw new Error('E_UNSUPPORTED: speech must stay on this computer');
  if (!track || track.kind !== 'audio' || track.readyState !== 'live') throw new Error('E_UNSUPPORTED: no live audio track');
  r.start(track);
}

/** Was any 100 ms of this audio louder than the silence line (the recorder's rule)? */
export function hasSound(b: PlayBuffer): boolean {
  if (b.duration <= 0) return false;
  const data = b.getChannelData(0);
  const win = Math.max(1, Math.round(b.sampleRate / 10));
  for (let i = 0; i < data.length; i += win) {
    let sum = 0;
    const end = Math.min(data.length, i + win);
    for (let j = i; j < end; j++) sum += data[j]! * data[j]!;
    if (10 * Math.log10(sum / (end - i) || 1e-16) > SILENCE_DBFS) return true;
  }
  return false;
}

const cleanText = (parts: readonly string[]): string | null => {
  const t = parts.join(' ').replace(/\s+/g, ' ').trim();
  return t === '' ? null : t;
};

// ---------- Speech ----------

interface Session {
  lang: string;
  track: MediaStreamTrack;
  /** Why it never listened: the status at listen(). */
  skipped: SpeechStatus | null;
  rec: Recognizer | null;
  done: string[];        // words of the recogniser's earlier runs (it restarts after a long pause)
  current: string[];     // this run's results so far, finished or not
  error: string | null;
  finishing: boolean;
  restarts: number;
  ended: Promise<void>;  // the recogniser has stopped for good
  end(): void;
}

/** The browser's Speech (contracts.ts). */
export function createSpeech(deps: SpeechDeps = {}): Speech {
  return new BrowserSpeech(deps);
}

class BrowserSpeech implements Speech {
  #SR: RecognizerClass | null;
  #languages: () => readonly string[];
  #Ctx: (new () => FileContext) | null;
  #now: () => number;
  #lang: string | null = null;
  #status: SpeechStatus = 'unavailable';
  /** Speech is off until the page reloads: no words twice in a row, or the browser said it can't. */
  #off: 'no-words' | 'broken' | null = null;
  #noWords = 0;
  #poll: ReturnType<typeof setInterval> | null = null;
  #installing = false;
  #cbs = new Set<(s: SpeechStatus, reason?: 'no-words') => void>();
  #sessions = new Map<string, Session>();
  #files: Promise<unknown> = Promise.resolve();
  #fileSeq = 0;

  constructor(d: SpeechDeps) {
    const g = globalThis as { SpeechRecognition?: RecognizerClass; webkitSpeechRecognition?: RecognizerClass;
      navigator?: Navigator; AudioContext?: unknown };
    this.#SR = d.recognizer !== undefined ? d.recognizer : (g.SpeechRecognition ?? g.webkitSpeechRecognition ?? null);
    this.#languages = d.languages ?? (() => g.navigator?.languages ?? (g.navigator?.language ? [g.navigator.language] : []));
    this.#Ctx = d.AudioContext !== undefined ? d.AudioContext : ((g.AudioContext as (new () => FileContext) | undefined) ?? null);
    this.#now = d.now ?? (() => Date.now());
  }

  #candidates(): string[] {
    const langs = [...new Set(this.#languages().filter((l) => typeof l === 'string' && l !== ''))];
    return langs.length ? langs : ['en-US'];
  }
  #locale(): string { return this.#lang ?? this.#candidates()[0]!; }

  #set(s: SpeechStatus, reason?: 'no-words'): void {
    if (s === this.#status && !reason) return;
    this.#status = s;
    for (const cb of this.#cbs) cb(s, reason);
  }

  /** What available() says, for the first of the user's languages this browser can do on this computer. */
  async #query(): Promise<SpeechStatus> {
    const SR = this.#SR;
    if (!usable(SR)) return 'unavailable';
    const langs = this.#lang && this.#installing ? [this.#lang] : this.#candidates();
    for (const lang of langs) {
      let a: string;
      try { a = await SR.available({ langs: [lang], processLocally: true }); } catch { continue; }
      const s: SpeechStatus | null = a === 'available' ? 'ready' : a === 'downloadable' ? 'needs-download'
        : a === 'downloading' ? 'downloading' : null;
      if (!s) continue;
      try { localRecognizer(SR, lang); } catch { return 'unavailable'; } // makes nothing start
      this.#lang = lang;
      return s;
    }
    return 'unavailable';
  }

  async status(): Promise<SpeechStatus> {
    if (this.#off) return 'unavailable';
    if (this.#poll) return this.#status; // a download is being watched
    const s = await this.#query();
    if (this.#off || this.#poll) return this.#status;
    this.#status = s;
    if (s === 'downloading') this.#watch();
    return s;
  }

  async install(): Promise<void> {
    const SR = this.#SR;
    if (this.#off || !usable(SR) || typeof SR.install !== 'function') return;
    const lang = this.#locale();
    let asked: Promise<boolean>;
    try {
      asked = SR.install({ langs: [lang], processLocally: true }); // first thing, while the click still counts
    } catch {
      asked = Promise.resolve(false);
    }
    this.#lang = lang;
    this.#installing = true;
    this.#set('downloading');
    this.#watch();
    void asked.then((ok) => ok, () => false).then(async (ok) => {
      this.#installing = false;
      const s = await this.#query();
      if (this.#off || !this.#poll) return;
      if (s === 'ready' || !ok) { this.#stopWatch(); this.#set(s); }
    });
  }

  /** Asks available() every 5 s until the pack is ready, for 30 minutes at most. */
  #watch(): void {
    if (this.#poll) return;
    const since = this.#now();
    this.#poll = setInterval(() => {
      void this.#query().then((s) => {
        if (!this.#poll || this.#off) return;
        const late = this.#now() - since >= INSTALL_GIVE_UP_MS;
        if (s === 'ready' || late || (!this.#installing && s !== 'downloading')) {
          this.#stopWatch();
          this.#set(s === 'downloading' ? 'needs-download' : s);
        }
      });
    }, SPEECH_INSTALL_POLL_MS);
  }
  #stopWatch(): void {
    if (this.#poll) clearInterval(this.#poll);
    this.#poll = null;
  }

  /** The browser can't do speech after all: off until the page reloads. */
  #broke(): void {
    if (this.#off) return;
    this.#off = 'broken';
    this.#stopWatch();
    this.#set('unavailable');
  }

  onStatus(cb: (s: SpeechStatus, reason?: 'no-words') => void): () => void {
    this.#cbs.add(cb);
    return () => { this.#cbs.delete(cb); };
  }

  listen(audioId: string, track: MediaStreamTrack): void {
    this.cancel(audioId);
    let end = () => {};
    const s: Session = {
      lang: this.#locale(), track, skipped: null, rec: null, done: [], current: [], error: null,
      finishing: false, restarts: 0, ended: new Promise<void>((r) => { end = r; }), end: () => end(),
    };
    this.#sessions.set(audioId, s);
    if (this.#off || this.#status !== 'ready' || !this.#SR) {
      s.skipped = this.#off ? 'unavailable' : this.#status;
      s.end();
      return;
    }
    this.#run(audioId, s);
  }

  #run(audioId: string, s: Session): void {
    if (s.track?.kind !== 'audio' || s.track.readyState !== 'live') { s.error = 'audio-capture'; s.end(); return; }
    let r: Recognizer;
    try {
      r = localRecognizer(this.#SR!, s.lang);
      r.continuous = true;
      r.interimResults = true; // so words still being worked on when the take ends aren't lost
      r.maxAlternatives = 1;
    } catch {
      s.error = 'service-not-allowed';
      this.#broke();
      s.end();
      return;
    }
    s.rec = r;
    s.current = [];
    r.onresult = (e) => {
      const words: string[] = [];
      for (let i = 0; i < e.results.length; i++) words.push(e.results[i]?.[0]?.transcript ?? '');
      s.current = words;
    };
    r.onerror = (e) => {
      if (e.error === 'aborted' || e.error === 'no-speech') return; // our own abort; a long pause
      s.error = e.error;
      if (!FATAL.has(e.error)) return;
      this.#broke();
      // Chrome may never send 'end' after these (spike), so don't wait for it
      if (s.rec === r) { s.done.push(...s.current); s.current = []; s.rec = null; }
      try { r.abort(); } catch { /* gone */ }
      s.end();
    };
    r.onend = () => {
      if (s.rec !== r) return;
      s.done.push(...s.current);
      s.current = [];
      s.rec = null;
      const again = !s.finishing && s.error === null && s.track.readyState === 'live' && s.restarts < MAX_RESTARTS
        && this.#sessions.get(audioId) === s && !this.#off;
      if (again) { s.restarts++; this.#run(audioId, s); } else s.end();
    };
    try {
      listenOn(r, s.track);
    } catch {
      // The track is live (checked above), so start(track) itself failed. ARCH-2 §11.4: a browser that won't take
      // the track can't do speech here.
      s.rec = null;
      s.error = 'service-not-allowed';
      this.#broke();
      s.end();
    }
  }

  async finish(audioId: string, heardSound: boolean): Promise<SpeechResult> {
    const s = this.#sessions.get(audioId);
    if (!s) return { text: null, locale: this.#locale(), error: this.#missing(this.#off ? 'unavailable' : this.#status) };
    s.finishing = true;
    if (s.skipped) {
      this.#sessions.delete(audioId);
      return { text: null, locale: s.lang, error: this.#missing(s.skipped) };
    }
    const r = s.rec;
    if (r) { try { r.stop(); } catch { /* already ending */ } }
    if (!(await within(s.ended, FINISH_WAIT_MS)) && s.rec) {
      const late = s.rec; // keeps what it heard so far (s.current)
      s.rec = null;
      try { late.abort(); } catch { /* gone */ }
    }
    if (this.#sessions.get(audioId) === s) this.#sessions.delete(audioId);
    return this.#result(cleanText([...s.done, ...s.current]), heardSound, s.lang, s.error);
  }

  #missing(st: SpeechStatus): 'no-model' | 'unavailable' {
    return st === 'needs-download' || st === 'downloading' ? 'no-model' : 'unavailable';
  }

  #result(text: string | null, heardSound: boolean, locale: string, error: string | null): SpeechResult {
    if (text !== null) { this.#noWords = 0; return { text, locale }; }
    if (error && FATAL.has(error)) return { text: null, locale, error: 'unavailable' };
    if (heardSound && !this.#off && ++this.#noWords >= 2) {
      // SPEC-2 §4.10: two takes with sound and no words; stop trying until the next reload
      this.#off = 'no-words';
      this.#stopWatch();
      this.#set('unavailable', 'no-words');
    }
    return error ? { text: null, locale, error: 'failed' } : { text: null, locale };
  }

  cancel(audioId: string): void {
    const s = this.#sessions.get(audioId);
    if (!s) return;
    this.#sessions.delete(audioId);
    s.finishing = true;
    const r = s.rec;
    s.rec = null;
    if (r) { try { r.abort(); } catch { /* gone */ } }
    s.end();
  }

  transcribeFile(bytes: Uint8Array, ext: AudioExt): Promise<SpeechResult> {
    const run = this.#files.then(() => this.#file(bytes, ext));
    this.#files = run.catch(() => {});
    return run;
  }

  /** Plays a saved recording into a track, silently and at normal speed, and listens to it. */
  async #file(bytes: Uint8Array, _ext: AudioExt): Promise<SpeechResult> {
    const st = await this.status();
    if (st !== 'ready') return { text: null, locale: this.#locale(), error: this.#missing(st) };
    const Ctx = this.#Ctx;
    if (!Ctx) return { text: null, locale: this.#locale(), error: 'unavailable' };
    const ac = new Ctx();
    let track: MediaStreamTrack | undefined;
    try {
      void ac.resume().catch(() => {});
      let buffer: PlayBuffer;
      try { buffer = await ac.decodeAudioData(bytes.slice().buffer); } catch { return { text: null, locale: this.#locale(), error: 'failed' }; }
      const heard = hasSound(buffer);
      const dest = ac.createMediaStreamDestination();
      const source = ac.createBufferSource();
      source.buffer = buffer;
      source.connect(dest); // to the track only, never the speakers
      track = dest.stream.getAudioTracks()[0];
      const id = `file-${++this.#fileSeq}`;
      this.listen(id, track!);
      const s = this.#sessions.get(id)!;
      const played = new Promise<void>((r) => { source.onended = () => r(); });
      source.start(ac.currentTime + FILE_LEAD_S);
      // until it has played, unless the recogniser gave up first
      await within(Promise.race([played, s.ended]), buffer.duration * 1000 + FILE_LEAD_S * 1000 + 5000);
      await within(s.ended, FILE_TAIL_MS);
      try { source.stop(); } catch { /* ended */ }
      return await this.finish(id, heard);
    } finally {
      track?.stop();
      void ac.close().catch(() => {});
    }
  }
}
