// Recording: the state machine around host.record/stopRecording/cancelRecording, and the recording pill
// (SPEC §4.2): number, red dot, timer, level meter, "↩ Save · esc Cancel · or click the next spot", the silence warning.
import type { Host, Recording } from '../host/host.ts';
import type { Store } from '../core/store.ts';
import { formatDuration, h, reducedMotion } from './dom.ts';
import { icon } from './icons.ts';
import { COPY } from './copy.ts';
import { announce } from './feedback.ts';

export type RecKind = 'new' | 'retake' | 'reply';
export interface Active { kind: RecKind; noteId: string; number: number; audioId: string; startedAt: number }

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
  private stopping: Promise<Recording | null> | null = null;
  private listeners = new Set<() => void>();
  onError: (e: RecordError) => void = () => {};
  private warnText: HTMLElement;
  private device: string | null = null;

  constructor(host: Host, store: Store) {
    this.host = host;
    this.store = store;
    this.numEl = h('span.num-chip');
    this.timeEl = h('span.time', null, '0:00');
    this.warnText = h('span', null, COPY.notHearing(null));
    const meter = h('span.meter', { 'aria-hidden': 'true' });
    for (let i = 0; i < BARS; i++) { const b = h('i'); this.bars.push(b); meter.append(b); }
    const [save, cancel, next] = COPY.saveCancelHint;
    this.pill = h('div.rec-pill', { role: 'status', 'aria-label': COPY.recording, 'data-testid': 'rec-pill', hidden: true },
      h('div.top', null, this.numEl, h('span.rec-dot', { 'aria-hidden': 'true' }), h('span.label', null, COPY.recording), this.timeEl, meter),
      h('div.warn', { role: 'alert' }, icon('alert'), this.warnText),
      h('div.keys', null, h('span', null, save), h('span', null, cancel), h('span.grow', null, next)));
    host.on('level', ({ dbfs, device }) => { if (device) this.device = device; this.onLevel(dbfs); });
    host.on('recordingStopped', () => {
      // the store attaches the take itself; just close the pill
      if (this.active) { announce(`Note ${this.active.number} saved`); this.finish(); }
    });
  }

  onChange(cb: () => void): () => void { this.listeners.add(cb); return () => this.listeners.delete(cb); }
  private emit(): void { for (const cb of this.listeners) cb(); }

  get busy(): boolean { return this.active !== null || this.stopping !== null; }

  /** Starts recording into `audioId`. Returns false (after calling onError) when the mic can't be used. */
  async start(a: Omit<Active, 'startedAt'>): Promise<boolean> {
    if (this.stopping) await this.stopping;
    this.active = { ...a, startedAt: Date.now() };
    this.loudSeen = false;
    this.numEl.textContent = String(a.number);
    this.pill.classList.remove('silent');
    this.pill.hidden = false;
    this.bars.forEach((b) => { b.style.height = '3px'; });
    this.tick();
    this.ticker = setInterval(() => this.tick(), 250);
    this.emit();
    try {
      await this.host.record(a.audioId);
      announce(COPY.recording);
      return true;
    } catch (e) {
      const code = String(e instanceof Error ? e.message : e).split(':')[0];
      const active = this.active;
      this.finish();
      if (active) this.store.recordingCancelled(active.audioId);
      this.onError(code === 'E_MIC_DENIED' ? 'denied' : code === 'E_NO_MIC' ? 'no-mic' : code === 'E_BUSY' ? 'busy' : 'other');
      return false;
    }
  }

  /** ↩, the next click, or Done: stops and saves. Resolves with the recording (null if nothing was recording). */
  async stop(): Promise<Recording | null> {
    if (this.stopping) return this.stopping;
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

  /** esc: throws the take away. */
  async cancel(): Promise<Active | null> {
    const a = this.active;
    if (!a) return null;
    this.finish();
    try { await this.host.cancelRecording(); } catch { /* already stopped */ }
    this.store.recordingCancelled(a.audioId);
    return a;
  }

  private finish(): void {
    this.active = null;
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
    this.pill.hidden = true;
    this.pill.classList.remove('silent');
    this.emit();
  }

  private tick(): void {
    if (!this.active) return;
    const ms = Date.now() - this.active.startedAt;
    this.timeEl.textContent = formatDuration(ms - (ms % 1000));
    const silent = !this.loudSeen && ms >= SILENCE_MS;
    if (silent !== this.pill.classList.contains('silent')) {
      this.pill.classList.toggle('silent', silent);
      if (silent) { this.warnText.textContent = COPY.notHearing(this.device); announce(COPY.notHearing(this.device), true); }
    }
  }

  private onLevel(dbfs: number): void {
    if (!this.active) return;
    if (dbfs > SILENCE_DB) this.loudSeen = true;
    if (this.loudSeen && this.pill.classList.contains('silent')) this.pill.classList.remove('silent');
    // shift the bars left and add the newest on the right: −60 dBFS is flat, 0 is full height
    const level = Math.max(0, Math.min(1, (dbfs + 60) / 60));
    for (let i = 0; i < BARS - 1; i++) this.bars[i]!.style.height = this.bars[i + 1]!.style.height;
    this.bars[BARS - 1]!.style.height = `${Math.round(3 + level * 17)}px`;
    if (reducedMotion()) return;
  }

  /** Puts the pill in the grey gutter beside the page, level with the pin; at the bottom of the canvas when the
   *  gutter is too narrow or the note has no spot. Never over the page. */
  position(geom: { page: DOMRect; spot: DOMRect; canvas: DOMRect } | null): void {
    const p = this.pill;
    if (p.hidden) return;
    const w = 284;
    if (!geom) { p.classList.add('docked'); return; }
    const right = geom.canvas.right - geom.page.right;
    const leftGap = geom.page.left - geom.canvas.left;
    let x: number | null = null;
    if (right >= w + 32) x = geom.page.right - geom.canvas.left + 16;
    else if (leftGap >= w + 32) x = geom.page.left - geom.canvas.left - 16 - w;
    if (x === null) {
      // no gutter: dock at the bottom of the canvas, or at the top when the spot is down there
      p.classList.add('docked');
      p.classList.toggle('at-top', geom.spot.bottom > geom.canvas.bottom - p.offsetHeight - 48);
      p.style.left = ''; p.style.top = '';
      return;
    }
    p.classList.remove('docked', 'at-top');
    const y = Math.max(12, Math.min(geom.canvas.height - p.offsetHeight - 12, geom.spot.top - geom.canvas.top - 22));
    p.style.left = `${x}px`;
    p.style.top = `${y}px`;
  }
}
