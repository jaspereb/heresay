// Recording: the state machine around host.record/stopRecording/cancelRecording, and the recording pill
// (SPEC §4.2): number, red dot, timer, level meter, "↩ Save · esc Cancel · or click the next spot", the silence warning.
import type { Host, Recording } from '../host/host.ts';
import type { Store } from '../core/store.ts';
import { formatDuration, h, reducedMotion } from './dom.ts';
import { icon } from './icons.ts';
import { keys } from './keys.ts';
import { BROWSER, COPY } from './copy.ts';
import { announce } from './feedback.ts';

export type RecKind = 'new' | 'retake' | 'reply';
/** A take. `startedAt` is null until the microphone really records (the first time, macOS asks for permission). */
export interface Active { kind: RecKind; noteId: string; number: number; audioId: string; startedAt: number | null }

const BARS = 14;
const SILENCE_DB = -45;
const SILENCE_MS = 4000;

export type RecordError = 'denied' | 'no-mic' | 'busy' | 'other';

export class Recorder {
  readonly pill: HTMLElement;
  active: Active | null = null;
  private host: Host;
  private store: Store;
  private bars: HTMLElement[] = [];
  private timeEl: HTMLElement;
  private numEl: HTMLElement;
  private loudSeen = false;
  private ticker: ReturnType<typeof setInterval> | null = null;
  private starting: Promise<boolean> | null = null;
  private stopping: Promise<Recording | null> | null = null;
  private listeners = new Set<() => void>();
  onError: (e: RecordError) => void = () => {};
  private warnText: HTMLElement;
  private labelEl: HTMLElement;
  private device: string | null = null;
  private offs: (() => void)[] = [];

  constructor(host: Host, store: Store) {
    this.host = host;
    this.store = store;
    this.numEl = h('span.num-chip');
    this.timeEl = h('span.time', null, '0:00');
    this.warnText = h('span', null, host.kind === 'browser' ? BROWSER.notHearing(null) : COPY.notHearing(null));
    const meter = h('span.meter', { 'aria-hidden': 'true' });
    for (let i = 0; i < BARS; i++) { const b = h('i'); this.bars.push(b); meter.append(b); }
    const [save, cancel, next] = host.kind === 'browser' ? BROWSER.saveCancel(keys.mac) : COPY.saveCancelHint;
    this.labelEl = h('span.label', null, COPY.recording);
    this.pill = h('div.rec-pill', { role: 'status', 'aria-label': COPY.recording, 'data-testid': 'rec-pill', hidden: true },
      h('div.top', null, this.numEl, h('span.rec-dot', { 'aria-hidden': 'true' }), this.labelEl, this.timeEl, meter),
      h('div.warn', { role: 'alert' }, icon('alert'), this.warnText),
      h('div.keys', null, h('span', null, save), h('span', null, cancel), h('span.grow', null, next)));
    this.offs.push(
      host.on('level', ({ dbfs, device }) => { if (device) this.device = device; this.onLevel(dbfs); }),
      host.on('recordingStopped', ({ recording }) => {
        // the store attaches the take itself; just close the pill
        if (this.active?.audioId === recording.audioId) { announce(`Note ${this.active.number} saved`); this.finish(); }
      }));
  }

  /** Stops listening to the host (the window is opening another document). */
  destroy(): void {
    for (const off of this.offs) off();
    this.offs = [];
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
    this.listeners.clear();
  }

  /** A take that carried on through a reload of the page. */
  resume(a: Active): void {
    this.active = a;
    this.numEl.textContent = String(a.number);
    this.labelEl.textContent = COPY.recording;
    this.pill.classList.remove('waiting', 'silent');
    this.loudSeen = true;
    this.pill.hidden = false;
    if (this.ticker) clearInterval(this.ticker);
    this.tick();
    this.ticker = setInterval(() => this.tick(), 250);
    this.emit();
  }

  onChange(cb: () => void): () => void { this.listeners.add(cb); return () => this.listeners.delete(cb); }
  private emit(): void { for (const cb of this.listeners) cb(); }

  get busy(): boolean { return this.active !== null || this.starting !== null || this.stopping !== null; }

  /** Starts recording into `audioId`. Returns false (after calling onError) when the mic can't be used, or when the
   *  take was stopped or cancelled before the microphone was ready. */
  async start(a: Omit<Active, 'startedAt'>): Promise<boolean> {
    if (this.stopping) await this.stopping;
    if (this.starting) await this.starting;
    const take: Active = { ...a, startedAt: null };
    this.active = take;
    this.loudSeen = false;
    this.numEl.textContent = String(a.number);
    this.pill.classList.remove('silent');
    this.pill.classList.add('waiting');
    this.labelEl.textContent = COPY.waitingForMic;
    this.timeEl.textContent = '';
    this.pill.hidden = false;
    this.bars.forEach((b) => { b.style.height = '3px'; });
    this.emit();
    const run = (async (): Promise<boolean> => {
      try {
        await this.host.record(a.audioId);
      } catch (e) {
        const code = String(e instanceof Error ? e.message : e).split(':')[0];
        if (this.active !== take) return false; // cancelled meanwhile: cancel() has tidied up
        this.finish();
        this.store.recordingCancelled(take.audioId);
        this.onError(code === 'E_MIC_DENIED' ? 'denied' : code === 'E_NO_MIC' ? 'no-mic' : code === 'E_BUSY' ? 'busy' : 'other');
        return false;
      }
      if (this.active !== take) {
        // Stopped or cancelled while macOS was still asking for the microphone: never leave it recording unseen.
        try { await this.host.cancelRecording(); } catch { /* not recording */ }
        return false;
      }
      take.startedAt = Date.now();
      this.pill.classList.remove('waiting');
      this.labelEl.textContent = COPY.recording;
      this.tick();
      this.ticker = setInterval(() => this.tick(), 250);
      announce(COPY.recording);
      this.emit();
      return true;
    })();
    this.starting = run;
    try { return await run; } finally { if (this.starting === run) this.starting = null; }
  }

  /** ↩, the next click, or Done: stops and saves. Resolves with the recording (null if nothing was recording). A take
   *  whose microphone isn't ready yet is cancelled instead: nothing was recorded. */
  async stop(): Promise<Recording | null> {
    if (this.stopping) return this.stopping;
    if (this.active && this.active.startedAt === null) {
      const a = this.active;
      this.finish();
      this.store.recordingCancelled(a.audioId);
      if (this.starting) await this.starting;
      return { audioId: a.audioId, durationMs: 0, peakDbfs: -160, silent: true };
    }
    const a = this.active;
    if (!a) return null;
    this.stopping = (async () => {
      try {
        const rec = await this.host.stopRecording();
        this.store.recorded(rec);
        announce(`Note ${a.number} saved`);
        return rec;
      } catch {
        // E_NOT_RECORDING: the host already stopped it (cap, device, closing) and the store has the take
        return null;
      } finally {
        this.finish();
        this.stopping = null;
      }
    })();
    return this.stopping;
  }

  /** esc: throws the take away. While the microphone is still starting, the start sees the take has gone and stops it
   *  as soon as it begins. */
  async cancel(): Promise<Active | null> {
    const a = this.active;
    if (!a) return null;
    this.finish();
    this.store.recordingCancelled(a.audioId);
    if (a.startedAt === null) {
      if (this.starting) await this.starting;
    } else {
      try { await this.host.cancelRecording(); } catch { /* already stopped */ }
    }
    return a;
  }

  private finish(): void {
    this.active = null;
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
    this.pill.hidden = true;
    this.pill.classList.remove('silent', 'waiting');
    this.emit();
  }

  private tick(): void {
    if (!this.active || this.active.startedAt === null) return;
    const ms = Date.now() - this.active.startedAt;
    this.timeEl.textContent = formatDuration(ms - (ms % 1000));
    const silent = !this.loudSeen && ms >= SILENCE_MS;
    if (silent !== this.pill.classList.contains('silent')) {
      this.pill.classList.toggle('silent', silent);
      if (silent) {
        // The browser names no microphone unless it gives its name (SPEC-2 §4.10).
        const text = this.host.kind === 'browser' ? BROWSER.notHearing(this.device) : COPY.notHearing(this.device);
        this.warnText.textContent = text;
        announce(text, true);
      }
    }
  }

  private onLevel(dbfs: number): void {
    if (!this.active || this.active.startedAt === null) return;
    if (dbfs > SILENCE_DB) this.loudSeen = true;
    if (this.loudSeen && this.pill.classList.contains('silent')) this.pill.classList.remove('silent');
    // shift the bars left and add the newest on the right: −60 dBFS is flat, 0 is full height
    const level = Math.max(0, Math.min(1, (dbfs + 60) / 60));
    for (let i = 0; i < BARS - 1; i++) this.bars[i]!.style.height = this.bars[i + 1]!.style.height;
    this.bars[BARS - 1]!.style.height = `${Math.round(3 + level * 17)}px`;
    if (reducedMotion()) return;
  }

  /** Puts the pill in the grey gutter beside the page, level with the pin. Without a gutter wide enough (or a spot) it
   *  docks over the bottom of the sidebar, just above its buttons, and over the bottom of the canvas only when the
   *  sidebar is hidden. Never over the page. */
  position(geom: { page: DOMRect; spot: DOMRect; canvas: DOMRect } | null,
    sidebar: { el: HTMLElement; bottom: number } | null, canvas: HTMLElement): void {
    const p = this.pill;
    if (p.hidden) return;
    const w = 284;
    let x: number | null = null;
    if (geom) {
      const right = geom.canvas.right - geom.page.right;
      const leftGap = geom.page.left - geom.canvas.left;
      if (right >= w + 32) x = geom.page.right - geom.canvas.left + 16;
      else if (leftGap >= w + 32) x = geom.page.left - geom.canvas.left - 16 - w;
    }
    if (x !== null && geom) {
      if (p.parentElement !== canvas) canvas.append(p);
      p.classList.remove('docked', 'docked-side');
      p.style.bottom = '';
      const y = Math.max(12, Math.min(geom.canvas.height - p.offsetHeight - 12, geom.spot.top - geom.canvas.top - 22));
      p.style.left = `${x}px`;
      p.style.top = `${y}px`;
      return;
    }
    p.style.left = ''; p.style.top = '';
    if (sidebar) {
      if (p.parentElement !== sidebar.el) sidebar.el.append(p);
      p.classList.remove('docked');
      p.classList.add('docked-side');
      p.style.bottom = `${sidebar.bottom + 10}px`;
    } else {
      if (p.parentElement !== canvas) canvas.append(p);
      p.classList.remove('docked-side');
      p.classList.add('docked');
      p.style.bottom = '';
    }
  }
}
