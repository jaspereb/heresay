// Fakes of the browser's media and speech APIs, for audio.test.ts and speech.test.ts in Node. Each records what was
// done to it, so the tests can check the rules: one microphone, the tracks stopped, and a recogniser that only ever
// starts on a track with processLocally set.
import type { Chunk, StoredChunk, TakeStore } from '../../src/host/browser/takes.ts';
import type { MeterContext, RecorderClass, RecorderLike } from '../../src/host/browser/audio.ts';
import type { FileContext, Recognizer, RecognizerClass } from '../../src/host/browser/speech.ts';

/** Lets promises and their callbacks run (setImmediate is never mocked). */
export const flush = async (times = 5): Promise<void> => {
  for (let i = 0; i < times; i++) await new Promise<void>((r) => setImmediate(r));
};

// ---------- Media ----------

export class FakeTrack extends EventTarget {
  readonly kind = 'audio';
  readyState: 'live' | 'ended' = 'live';
  stops = 0;
  readonly label: string;
  constructor(label = 'Test Microphone') { super(); this.label = label; }
  stop(): void { this.stops++; this.readyState = 'ended'; } // like the browser: no 'ended' event
  /** The microphone goes away (unplugged). */
  unplug(): void { this.readyState = 'ended'; this.dispatchEvent(new Event('ended')); }
}
export class FakeStream {
  readonly tracks: FakeTrack[];
  constructor(tracks: FakeTrack[] = [new FakeTrack()]) { this.tracks = tracks; }
  getTracks(): FakeTrack[] { return this.tracks; }
  getAudioTracks(): FakeTrack[] { return this.tracks; }
}
export const asStream = (s: FakeStream): MediaStream => s as unknown as MediaStream;
export const asTrack = (t: FakeTrack): MediaStreamTrack => t as unknown as MediaStreamTrack;

export interface Mic {
  calls: MediaStreamConstraints[];
  streams: FakeStream[];
  getUserMedia(c: MediaStreamConstraints): Promise<MediaStream>;
  /** Makes the next getUserMedia fail with this DOMException name. */
  failNext: string | null;
  /** Makes getUserMedia wait until release() (the browser's permission prompt). */
  hold: boolean;
  release(): void;
}
export function fakeMic(label = 'Test Microphone'): Mic {
  let waiting: (() => void)[] = [];
  const mic: Mic = {
    calls: [], streams: [], failNext: null, hold: false,
    release: () => { const w = waiting; waiting = []; for (const r of w) r(); },
    getUserMedia: async (c) => {
      mic.calls.push(c);
      if (mic.hold) await new Promise<void>((r) => waiting.push(r));
      if (mic.failNext) { const name = mic.failNext; mic.failNext = null; throw Object.assign(new Error(name), { name }); }
      const s = new FakeStream([new FakeTrack(label)]);
      mic.streams.push(s);
      return asStream(s);
    },
  };
  return mic;
}

export class FakeRecorder implements RecorderLike {
  static supported = new Set<string>(['audio/mp4;codecs=mp4a.40.2', 'audio/webm;codecs=opus']);
  static instances: FakeRecorder[] = [];
  static isTypeSupported(t: string): boolean { return FakeRecorder.supported.has(t); }
  state: 'inactive' | 'recording' | 'paused' = 'inactive';
  timeslice: number | undefined;
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readonly mimeType: string;
  readonly stream: FakeStream;
  readonly options: { mimeType: string; audioBitsPerSecond: number };
  private n = 0;
  constructor(stream: MediaStream, o: { mimeType: string; audioBitsPerSecond: number }) {
    this.stream = stream as unknown as FakeStream;
    this.options = o;
    this.mimeType = o.mimeType;
    FakeRecorder.instances.push(this);
  }
  start(timeslice?: number): void { this.timeslice = timeslice; this.state = 'recording'; }
  /** One timeslice of audio: bytes "c0", "c1", … */
  tick(): void {
    if (this.state !== 'recording') return;
    this.ondataavailable?.({ data: new Blob([`c${this.n++}`]) });
  }
  stop(): void {
    if (this.state === 'inactive') throw Object.assign(new Error('inactive'), { name: 'InvalidStateError' });
    this.state = 'inactive';
    // like the browser: the last data, then stop, both a moment later
    setImmediate(() => { this.ondataavailable?.({ data: new Blob([`c${this.n++}`]) }); this.onstop?.(); });
  }
  static reset(): void {
    FakeRecorder.instances = [];
    FakeRecorder.supported = new Set(['audio/mp4;codecs=mp4a.40.2', 'audio/webm;codecs=opus']);
  }
}
export const Recorder = FakeRecorder as unknown as RecorderClass;

/** An AudioContext whose analyser reads a steady wave of `amplitude` (0: silence). */
export class FakeMeterContext implements MeterContext {
  static instances: FakeMeterContext[] = [];
  static amplitude = 0.3;
  state = 'running';
  closed = false;
  constructor() { FakeMeterContext.instances.push(this); }
  async resume(): Promise<void> {}
  async close(): Promise<void> { this.closed = true; this.state = 'closed'; }
  createMediaStreamSource(_s: MediaStream) { return { connect: (_n: unknown) => undefined, disconnect: () => {} }; }
  createAnalyser() {
    return {
      fftSize: 2048,
      getFloatTimeDomainData: (a: Float32Array<ArrayBuffer>) => {
        for (let i = 0; i < a.length; i++) a[i] = FakeMeterContext.amplitude * Math.sin(i / 7);
      },
    };
  }
  static reset(): void { FakeMeterContext.instances = []; FakeMeterContext.amplitude = 0.3; }
}

export interface MemoryTakes extends TakeStore { rows: Map<string, StoredChunk>; failPuts: boolean }
export function memoryTakes(): MemoryTakes {
  const rows = new Map<string, StoredChunk>();
  const store: MemoryTakes = {
    rows, failPuts: false,
    put: async (audioId: string, seq: number, chunk: Chunk) => {
      if (store.failPuts) throw new Error('QuotaExceededError');
      rows.set(`${audioId}#${seq}`, { audioId, seq, chunk });
    },
    all: async () => [...rows.values()],
    clear: async (audioId: string) => { for (const [k, v] of rows) if (v.audioId === audioId) rows.delete(k); },
  };
  return store;
}

// ---------- Speech ----------

/** A record of every start() any fake recogniser saw that broke a rule. Must stay empty. */
export const violations: string[] = [];

interface SRConfig {
  /** What available() answers per language ('available', 'downloadable', 'downloading', 'unavailable'). */
  answers: Record<string, string>;
  /** processLocally = true doesn't stick (a browser that would use a server). */
  ignoresLocal: boolean;
  hasProcessLocally: boolean;
  hasAvailable: boolean;
  /** What install() resolves with; null: it waits for resolveInstall(). */
  installResult: boolean | null;
  /** stop() ends the recogniser by itself (false: it hangs, to test the 5 s wait). */
  endsOnStop: boolean;
}

export interface FakeSR extends RecognizerClass {
  instances: FakeRecognizer[];
  installs: { langs: string[]; processLocally: boolean }[];
  config: SRConfig;
  resolveInstall(ok: boolean): void;
}

export class FakeRecognizer implements Recognizer {
  lang = '';
  continuous = false;
  interimResults = false;
  maxAlternatives = 1;
  #local = false;
  onresult: ((e: { results: { length: number; [i: number]: { length: number; [j: number]: { transcript: string } } } }) => void) | null = null;
  onerror: ((e: { error: string }) => void) | null = null;
  onend: (() => void) | null = null;
  started: MediaStreamTrack[] = [];
  stopped = 0;
  aborted = 0;
  running = false;
  private results: { transcript: string; isFinal: boolean }[] = [];
  private config: SRConfig;
  constructor(config: SRConfig) { this.config = config; }
  get processLocally(): boolean { return this.#local; }
  set processLocally(v: boolean) { if (!this.config.ignoresLocal) this.#local = v; }
  start(track?: MediaStreamTrack): void {
    if (this.#local !== true) violations.push('start() without processLocally');
    if (!track) violations.push('start() without a track');
    if (!track || this.#local !== true) throw new Error('rule broken');
    this.started.push(track);
    this.running = true;
    this.results = [];
  }
  /** The recogniser hears words. final: false keeps them open (interim). */
  say(text: string, final = true): void {
    const last = this.results[this.results.length - 1];
    if (last && !last.isFinal) this.results.pop();
    this.results.push({ transcript: text, isFinal: final });
    const list = this.results.map((r) => Object.assign([{ transcript: r.transcript }], { isFinal: r.isFinal }));
    this.onresult?.({ results: list });
  }
  fail(error: string): void { this.onerror?.({ error }); this.end(); }
  end(): void { if (!this.running) return; this.running = false; this.onend?.(); }
  stop(): void { this.stopped++; if (this.config.endsOnStop) setImmediate(() => this.end()); }
  abort(): void { this.aborted++; setImmediate(() => { this.onerror?.({ error: 'aborted' }); this.end(); }); }
}

export function fakeSR(over: Partial<SRConfig> = {}): FakeSR {
  const config: SRConfig = { answers: { 'en-AU': 'available' }, ignoresLocal: false, hasProcessLocally: true,
    hasAvailable: true, installResult: true, endsOnStop: true, ...over };
  let resolveInstall: (ok: boolean) => void = () => {};
  const instances: FakeRecognizer[] = [];
  const installs: { langs: string[]; processLocally: boolean }[] = [];
  function SR(this: unknown) {
    const r = new FakeRecognizer(config);
    instances.push(r);
    return r;
  }
  const proto: object = config.hasProcessLocally ? { processLocally: false } : {};
  const cls = Object.assign(SR, {
    prototype: proto, instances, installs, config,
    resolveInstall: (ok: boolean) => resolveInstall(ok),
  }) as unknown as FakeSR;
  if (config.hasAvailable) {
    cls.available = async (o) => {
      if (!o.processLocally) violations.push('available() without processLocally');
      return config.answers[o.langs[0]!] ?? 'unavailable';
    };
  }
  cls.install = (o) => {
    installs.push(o);
    if (!o.processLocally) violations.push('install() without processLocally');
    if (config.installResult !== null) return Promise.resolve(config.installResult);
    return new Promise<boolean>((r) => { resolveInstall = r; });
  };
  return cls;
}

/** An AudioContext for transcribeFile: decodes any bytes to `seconds` of audio at `amplitude`, and plays in real
 *  (mocked) time. Records where the player was connected. */
export class FakeFileContext implements FileContext {
  static instances: FakeFileContext[] = [];
  static seconds = 2;
  static amplitude = 0.3;
  static failDecode = false;
  currentTime = 0;
  closed = false;
  connections: unknown[] = [];
  tracks: FakeTrack[] = [];
  started: number[] = [];
  readonly dest = { stream: asStream(new FakeStream()) };
  constructor() { FakeFileContext.instances.push(this); this.tracks = (this.dest.stream as unknown as FakeStream).tracks; }
  async resume(): Promise<void> {}
  async close(): Promise<void> { this.closed = true; }
  async decodeAudioData(_d: ArrayBuffer) {
    if (FakeFileContext.failDecode) throw new Error('EncodingError');
    const rate = 1000;
    const data = new Float32Array(FakeFileContext.seconds * rate).map((_, i) => FakeFileContext.amplitude * Math.sin(i / 3));
    return { duration: FakeFileContext.seconds, sampleRate: rate, getChannelData: () => data };
  }
  createMediaStreamDestination() { return this.dest; }
  createBufferSource() {
    const ctx = this;
    const src = {
      buffer: null as { duration: number; sampleRate: number; getChannelData(c: number): Float32Array } | null,
      onended: null as (() => void) | null,
      connect(n: unknown) { ctx.connections.push(n); return n; },
      start(when = 0) {
        ctx.started.push(when);
        setTimeout(() => src.onended?.(), (when + (src.buffer?.duration ?? 0)) * 1000);
      },
      stop() {},
    };
    return src;
  }
  static reset(): void { FakeFileContext.instances = []; FakeFileContext.seconds = 2; FakeFileContext.amplitude = 0.3; FakeFileContext.failDecode = false; }
}
