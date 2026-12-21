// Recording in the browser (ARCH-2 §10.1, §10.2): the browser's AudioCapture.
//
// - One getUserMedia stream per take. The recorder records its track, and start() hands the very same track to the
//   speech recogniser, which must never open a microphone itself. The tracks stop when the take ends, so the
//   browser's microphone indicator goes off.
// - AAC by name ('audio/mp4;codecs=mp4a.40.2' → .m4a, as the Mac records), else Opus in WebM (.webm).
// - Level 20 times a second from an AnalyserNode, with the microphone's name when the browser gives one. A take is
//   silent when nothing in it rose above −45 dBFS, the Mac's rule (mac/Sources/Heresay/Recorder.swift). The meter
//   runs on a page timer, which the browser slows to once a second in a hidden window, so it can miss every word; a
//   take the meter calls silent is checked again on its recorded audio before it's called silent (judgeSilence).
// - Stops by itself at 5:00 ('cap') or when the microphone goes away ('device').
// - Every chunk goes to IndexedDB as it comes (takes.ts), so a closed page can be recovered by leftovers().
import type { AudioCapture, FinishedTake } from './contracts.ts';
import { AUDIO_BITS_PER_SECOND, AUDIO_FORMATS, AUDIO_TIMESLICE_MS, TAKE_CAP_MS } from './names.ts';
import { idbTakeStore, joinLeftovers, type Chunk, type JudgeSilence, type TakeStore } from './takes.ts';

export const SILENCE_DBFS = -45;
export const FLOOR_DBFS = -160;
const LEVEL_MS = 50;         // 20 a second
const FFT_SIZE = 4096;       // ≈ 85 ms at 48 kHz, close to the Mac's 100 ms silence window
const STOP_WAIT_MS = 3000;   // how long stop() waits for the recorder's last chunk

/** The parts of MediaRecorder used here. */
export interface RecorderLike {
  readonly state: 'inactive' | 'recording' | 'paused';
  readonly mimeType: string;
  ondataavailable: ((e: { data: Blob }) => void) | null;
  onstop: (() => void) | null;
  onerror: (() => void) | null;
  start(timeslice?: number): void;
  stop(): void;
}
export interface RecorderClass {
  new (stream: MediaStream, o: { mimeType: string; audioBitsPerSecond: number }): RecorderLike;
  isTypeSupported(type: string): boolean;
}
/** The parts of AudioContext the level meter uses. */
export interface MeterContext {
  readonly state: string;
  resume(): Promise<void>;
  close(): Promise<void>;
  createMediaStreamSource(s: MediaStream): { connect(n: unknown): unknown; disconnect(): void };
  createAnalyser(): { fftSize: number; getFloatTimeDomainData(a: Float32Array<ArrayBuffer>): void };
}

/** Decoded audio, as far as the silence check needs it (an AudioBuffer). */
export interface DecodedAudio { readonly sampleRate: number; getChannelData(channel: number): Float32Array }
/** Decodes a recording; rejects when it can't. */
export type Decode = (bytes: Uint8Array) => Promise<DecodedAudio>;

/** The browser's decoder (OfflineAudioContext), or null where there is none. */
function browserDecode(): Decode | null {
  const Off = (globalThis as { OfflineAudioContext?: typeof OfflineAudioContext }).OfflineAudioContext;
  return Off ? (bytes) => new Off(1, 1, 48_000).decodeAudioData(bytes.slice().buffer) : null;
}

/** Whether any 100 ms of the audio rose above the silence line (the Mac's windows), and its loudest sample. */
export function loudness(a: DecodedAudio): { heard: boolean; peak: number } {
  const data = a.getChannelData(0);
  const win = Math.max(1, Math.round(a.sampleRate / 10));
  let heard = false;
  let peak = 0;
  for (let i = 0; i < data.length; i += win) {
    const end = Math.min(data.length, i + win);
    let sum = 0;
    for (let j = i; j < end; j++) {
      const v = data[j]!;
      sum += v * v;
      const abs = Math.abs(v);
      if (abs > peak) peak = abs;
    }
    if (!heard && 10 * Math.log10(sum / (end - i) || 1e-16) > SILENCE_DBFS) heard = true;
  }
  return { heard, peak };
}

/** Is this take silent? Only when the level meter heard nothing AND its decoded audio has nothing above the line.
 *  A take that can't be decoded is never silent: calling it silent would throw its words away. */
export async function judgeSilence(bytes: Uint8Array, meter: { peakDbfs: number; heard: boolean } | null,
  decode: Decode | null): Promise<{ silent: boolean; peakDbfs: number }> {
  if (meter?.heard) return { silent: false, peakDbfs: meter.peakDbfs };
  let decoded: { heard: boolean; peak: number } | null = null;
  if (decode && bytes.length > 0) {
    try { decoded = loudness(await decode(bytes)); } catch { decoded = null; }
  }
  if (!decoded) return { silent: false, peakDbfs: meter?.peakDbfs ?? 0 };
  const peakDbfs = Math.max(meter?.peakDbfs ?? FLOOR_DBFS, peakToDbfs(decoded.peak));
  return { silent: !decoded.heard, peakDbfs };
}

/** Everything comes from the browser unless given. Tests pass fakes; fakeAudio() passes a synthetic microphone. */
export interface AudioDeps {
  getUserMedia?: (c: MediaStreamConstraints) => Promise<MediaStream>;
  Recorder?: RecorderClass;
  /** null: no level meter (levels aren't sent, and no take is called silent). */
  AudioContext?: (new () => MeterContext) | null;
  takes?: TakeStore;
  /** Decodes a take for the silence check; null: none (a take the meter calls silent is then not called silent). */
  decode?: Decode | null;
  /** A steady clock in ms, for durations. */
  now?: () => number;
  /** Wall-clock ms since 1970, to order recovered takes. */
  wallClock?: () => number;
  capMs?: number;
}

type Format = (typeof AUDIO_FORMATS)[number];

/** The first format the browser records, asked for by name (plain 'audio/mp4' records Opus). null: neither. */
export function pickFormat(isTypeSupported: (t: string) => boolean): Format | null {
  return AUDIO_FORMATS.find((f) => { try { return isTypeSupported(f.mimeType); } catch { return false; } }) ?? null;
}

/** The error a host reports when getUserMedia fails (the codes the UI knows, PROTOCOL.md §12). */
export function micError(e: unknown): string {
  const name = typeof e === 'object' && e !== null && 'name' in e ? String(e.name) : '';
  switch (name) {
    case 'NotAllowedError': case 'SecurityError': case 'PermissionDeniedError':
      return 'E_MIC_DENIED: the microphone is off for Heresay';
    case 'NotReadableError': case 'AbortError': case 'TrackStartError':
      return 'E_BUSY: another app is using the microphone';
    default:
      return 'E_NO_MIC: no microphone found';
  }
}

/** RMS level in dBFS (rounded to 0.1, as the Mac sends it) and the loudest sample of one block of audio. */
export function measure(samples: ArrayLike<number>): { dbfs: number; peak: number } {
  let sum = 0;
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]!;
    sum += s * s;
    const a = Math.abs(s);
    if (a > peak) peak = a;
  }
  const meanSquare = samples.length ? sum / samples.length : 0;
  const dbfs = meanSquare > 0 ? Math.max(FLOOR_DBFS, 10 * Math.log10(meanSquare)) : FLOOR_DBFS;
  return { dbfs: Math.round(dbfs * 10) / 10, peak };
}

const peakToDbfs = (peak: number): number =>
  peak > 0 ? Math.round(Math.max(FLOOR_DBFS, 20 * Math.log10(peak)) * 10) / 10 : FLOOR_DBFS;

interface Meter { peak: number; heard: boolean; ran: boolean; stop(): void }

function startMeter(Ctx: (new () => MeterContext) | null, stream: MediaStream, onLevel: (dbfs: number) => void): Meter | null {
  if (!Ctx) return null;
  let ac: MeterContext | null = null;
  try {
    const ctx = new Ctx();
    ac = ctx;
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = FFT_SIZE;
    source.connect(analyser); // never to the speakers
    void ctx.resume().catch(() => {});
    const buf = new Float32Array(analyser.fftSize);
    const m: Meter = {
      peak: 0, heard: false, ran: false,
      stop: () => {
        clearInterval(timer);
        try { source.disconnect(); } catch { /* already */ }
        void ctx.close().catch(() => {});
      },
    };
    const timer = setInterval(() => {
      if (ctx.state !== 'running') return; // a suspended context reads zeros: that's not silence
      analyser.getFloatTimeDomainData(buf);
      const { dbfs, peak } = measure(buf);
      m.ran = true;
      if (peak > m.peak) m.peak = peak;
      if (dbfs > SILENCE_DBFS) m.heard = true;
      onLevel(dbfs);
    }, LEVEL_MS);
    return m;
  } catch {
    if (ac) void ac.close().catch(() => {});
    return null;
  }
}

interface Take {
  audioId: string;
  reviewKey: string;
  format: Format;
  mime: string;
  stream: MediaStream;
  track: MediaStreamTrack;
  recorder: RecorderLike;
  meter: Meter | null;
  t0: number;
  startedAt: number;
  chunks: Blob[];
  seq: number;
  writes: Promise<void>;
  stopped: Promise<void>;
  capTimer: ReturnType<typeof setTimeout> | null;
  /** Set once the take has stopped recording: by stop(), cancel(), the cap or a lost microphone. */
  endAt: number | null;
  endedBy: 'cap' | 'device' | null;
  /** No more chunks are wanted (stop() has its bytes, or cancel() threw them away). */
  closed: boolean;
}

/** The browser's AudioCapture (contracts.ts). One take at a time. */
export function createAudioCapture(deps: AudioDeps = {}): AudioCapture {
  return new BrowserAudio(deps);
}

class BrowserAudio implements AudioCapture {
  #gum: (c: MediaStreamConstraints) => Promise<MediaStream>;
  #Recorder: RecorderClass | null;
  #Ctx: (new () => MeterContext) | null;
  #takes: TakeStore;
  #judge: JudgeSilence;
  #now: () => number;
  #wall: () => number;
  #capMs: number;
  #take: Take | null = null;
  #starting: Promise<unknown> | null = null;
  #levelCbs = new Set<(dbfs: number, device?: string) => void>();
  #endedCbs = new Set<(reason: 'cap' | 'device') => void>();

  constructor(d: AudioDeps) {
    const g = globalThis as { navigator?: Navigator; MediaRecorder?: unknown; AudioContext?: unknown };
    this.#gum = d.getUserMedia ?? ((c) => {
      const md = g.navigator?.mediaDevices;
      return md ? md.getUserMedia(c) : Promise.reject(new TypeError('no mediaDevices'));
    });
    this.#Recorder = d.Recorder ?? ((g.MediaRecorder as RecorderClass | undefined) ?? null);
    this.#Ctx = d.AudioContext !== undefined ? d.AudioContext : ((g.AudioContext as (new () => MeterContext) | undefined) ?? null);
    this.#takes = d.takes ?? idbTakeStore();
    const decode = d.decode !== undefined ? d.decode : browserDecode();
    this.#judge = (bytes, meter) => judgeSilence(bytes, meter, decode);
    this.#now = d.now ?? (() => performance.now());
    this.#wall = d.wallClock ?? (() => Date.now());
    this.#capMs = d.capMs ?? TAKE_CAP_MS;
  }

  /** reviewKey: the review's id (notes.json review.id), which stays the same whatever record opened the review, so
   *  a take cut off here is found again by leftovers() on any later open of it. */
  async start(audioId: string, reviewKey: string): Promise<MediaStreamTrack> {
    if (this.#take || this.#starting) throw new Error('E_BUSY: another note is recording');
    const p = this.#open(audioId, reviewKey);
    this.#starting = p;
    try { return await p; } finally { this.#starting = null; }
  }

  async #open(audioId: string, reviewKey: string): Promise<MediaStreamTrack> {
    const Recorder = this.#Recorder;
    const format = Recorder ? pickFormat((t) => Recorder.isTypeSupported(t)) : null;
    if (!Recorder || !format) throw new Error("E_UNSUPPORTED: this browser can't record AAC or Opus");
    let stream: MediaStream;
    try {
      stream = await this.#gum({ audio: { channelCount: 1 } });
    } catch (e) {
      throw new Error(micError(e));
    }
    const stopTracks = () => { for (const t of stream.getTracks()) t.stop(); };
    const track = stream.getAudioTracks()[0];
    if (!track) { stopTracks(); throw new Error('E_NO_MIC: no microphone found'); }
    let recorder: RecorderLike;
    try {
      recorder = new Recorder(stream, { mimeType: format.mimeType, audioBitsPerSecond: AUDIO_BITS_PER_SECOND });
    } catch {
      stopTracks();
      throw new Error("E_UNSUPPORTED: this browser can't record AAC or Opus");
    }
    let stoppedNow = () => {};
    const take: Take = {
      audioId, reviewKey, format, mime: format.mimeType, stream, track, recorder, meter: null,
      t0: 0, startedAt: 0, chunks: [], seq: 0, writes: Promise.resolve(),
      stopped: new Promise<void>((r) => { stoppedNow = r; }),
      capTimer: null, endAt: null, endedBy: null, closed: false,
    };
    recorder.ondataavailable = (e) => this.#chunk(take, e.data);
    recorder.onstop = () => { stoppedNow(); this.#end(take, 'device'); }; // a stop nobody asked for: the mic went
    recorder.onerror = () => this.#end(take, 'device');
    track.addEventListener('ended', () => this.#end(take, 'device'));
    try {
      recorder.start(AUDIO_TIMESLICE_MS);
    } catch {
      stopTracks();
      throw new Error('E_NO_MIC: the microphone stopped before recording began');
    }
    take.t0 = this.#now();
    take.startedAt = this.#wall();
    take.mime = recorder.mimeType || format.mimeType;
    const device = track.label || undefined;
    take.meter = startMeter(this.#Ctx, stream, (dbfs) => {
      if (take.endAt !== null) return;
      for (const cb of this.#levelCbs) cb(dbfs, device);
    });
    take.capTimer = setTimeout(() => this.#end(take, 'cap'), this.#capMs);
    this.#take = take;
    return track;
  }

  #chunk(take: Take, blob: Blob | null | undefined): void {
    if (take.closed || !blob || blob.size === 0) return;
    take.chunks.push(blob);
    const seq = take.seq++;
    const m = take.meter;
    const at = (take.endAt ?? this.#now()) - take.t0;
    const chunk: Chunk = {
      reviewKey: take.reviewKey, mime: take.mime, blob, startedAt: take.startedAt,
      at: Math.round(Math.min(this.#capMs, at)),
      peakDbfs: m?.ran ? peakToDbfs(m.peak) : null, heard: m?.heard ?? false,
    };
    // In order, one at a time. A failed write costs only the recovery of this take, never the recording.
    take.writes = take.writes.then(() => this.#takes.put(take.audioId, seq, chunk).catch(() => {}));
  }

  /** Stops recording: the recorder, the meter, the cap timer and, once the recorder has handed over its last chunk,
   *  the microphone. */
  #halt(take: Take, at: number): void {
    take.endAt = at;
    if (take.capTimer !== null) clearTimeout(take.capTimer);
    take.capTimer = null;
    take.meter?.stop();
    if (take.recorder.state !== 'inactive') {
      try { take.recorder.stop(); } catch { /* already stopping */ }
    }
    const stopTracks = () => { for (const t of take.stream.getTracks()) t.stop(); };
    void within(take.stopped, STOP_WAIT_MS).then(stopTracks);
  }

  /** The take stopped by itself. The caller hears it through onEnded and then calls stop(). */
  #end(take: Take, reason: 'cap' | 'device'): void {
    if (take !== this.#take || take.endAt !== null) return;
    take.endedBy = reason;
    this.#halt(take, reason === 'cap' ? take.t0 + this.#capMs : this.#now());
    for (const cb of this.#endedCbs) cb(reason);
  }

  async stop(): Promise<FinishedTake> {
    if (this.#starting) await this.#starting.catch(() => {});
    const take = this.#take;
    if (!take || take.closed) throw new Error('E_NOT_RECORDING: nothing is recording');
    if (take.endAt === null) this.#halt(take, this.#now());
    await within(take.stopped, STOP_WAIT_MS);
    take.closed = true;
    await take.writes;
    if (this.#take === take) this.#take = null;
    const m = take.meter;
    const bytes = new Uint8Array(await new Blob(take.chunks, { type: take.format.contentType }).arrayBuffer());
    const { silent, peakDbfs } = await this.#judge(bytes, m?.ran ? { peakDbfs: peakToDbfs(m.peak), heard: m.heard } : null);
    return {
      audioId: take.audioId, bytes, ext: take.format.ext,
      recording: {
        audioId: take.audioId,
        durationMs: Math.max(0, Math.round(Math.min(this.#capMs, take.endAt! - take.t0))),
        peakDbfs, silent,
      },
    };
  }

  async cancel(): Promise<void> {
    if (this.#starting) await this.#starting.catch(() => {});
    const take = this.#take;
    if (!take || take.closed) return;
    take.closed = true;
    if (take.endAt === null) this.#halt(take, this.#now());
    if (this.#take === take) this.#take = null;
    await take.writes;
    await this.#takes.clear(take.audioId).catch(() => {});
  }

  onLevel(cb: (dbfs: number, device?: string) => void): () => void {
    this.#levelCbs.add(cb);
    return () => { this.#levelCbs.delete(cb); };
  }

  onEnded(cb: (reason: 'cap' | 'device') => void): () => void {
    this.#endedCbs.add(cb);
    return () => { this.#endedCbs.delete(cb); };
  }

  /** reviewKey: the review's id (notes.json review.id), as start() was given it. */
  leftovers(reviewKey: string): Promise<FinishedTake[]> {
    return joinLeftovers(this.#takes, reviewKey, this.#take?.audioId, { now: this.#wall(), judge: this.#judge });
  }

  async clear(audioId: string): Promise<void> {
    await this.#takes.clear(audioId);
  }
}

/** Waits for `p`, or `ms` at most. True when `p` settled first. */
export function within(p: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((r) => { timer = setTimeout(() => r(false), ms); });
  return Promise.race([p.then(() => true, () => true), late]).finally(() => clearTimeout(timer));
}
