// Watching the review's files (ARCH-2 §9), the browser's twin of ReviewPoller.swift. Every second: agent.json's stamp
// (size, modification time), that the folder and notes.json are still there, and the live PDF's stamp. A new PDF
// stamp has to hold for two polls before it's hashed.
//
// PollCore does one poll; it runs in poll-worker.js when the handles are real (worker timers aren't slowed in a hidden
// window, and handles can be posted to a worker), else on the page (the Node shim and the in-memory fake, whose
// handles can't be posted). FileSystemObserver, where the browser has it, and the page becoming visible both make a
// poll happen at once; polling stays the source of truth.
import type { FsDir } from './contracts.ts';
import { MAX_PDF_BYTES, POLL_MS } from './names.ts';
import { dirOrNull, kindOf, readBytes, sameStamp, sha256, stampOf, type Stamp } from './fsutil.ts';

export interface PollTarget {
  /** The PDF's folder, which holds the notes folder. */
  pdfDir: FsDir;
  pdfName: string;
  folderName: string;
}

/** What a poll found. */
export type PollEvent =
  | { type: 'agent' }                 // agent.json was created, changed or removed: read it and compare hashes
  | { type: 'gone' }                  // the folder or notes.json was deleted (and no round start is staged)
  | { type: 'pdf'; sha: string };     // the live PDF settled on a new stamp with this hash

export class PollCore {
  readonly #t: PollTarget;
  #agent: Stamp | null = null;
  #pdf: Stamp | null = null;
  #steady = 0;
  #hashed: Stamp | null = null;

  constructor(t: PollTarget) { this.#t = t; }

  /** Starts from the files as they are now: their current state counts as seen. */
  async resync(): Promise<void> {
    const folder = await dirOrNull(this.#t.pdfDir, this.#t.folderName).catch(() => null);
    this.#agent = folder ? await stampOf(folder, 'agent.json') : null;
    this.#pdf = await stampOf(this.#t.pdfDir, this.#t.pdfName);
    this.#hashed = this.#pdf;
    this.#steady = 0;
  }

  async poll(): Promise<PollEvent[]> {
    const events: PollEvent[] = [];
    const folder = await dirOrNull(this.#t.pdfDir, this.#t.folderName).catch(() => null);
    const notesMissing = folder !== null && (await kindOf(folder, 'notes.json').catch(() => 'missing')) === 'missing'
      && (await kindOf(folder, '.next').catch(() => 'missing')) === 'missing';
    if (!folder || notesMissing) return [{ type: 'gone' }];

    const agent = await stampOf(folder, 'agent.json');
    if (!sameStamp(agent, this.#agent)) {
      this.#agent = agent;
      events.push({ type: 'agent' });
    }

    const pdf = await stampOf(this.#t.pdfDir, this.#t.pdfName);
    if (!sameStamp(pdf, this.#pdf)) {
      this.#pdf = pdf;
      this.#steady = 0;
    } else if (pdf) {
      this.#steady += 1;
    }
    if (pdf && this.#steady >= 1 && !sameStamp(pdf, this.#hashed)) {
      // Marked as hashed only once the read worked: a failed read (the file busy, or changing) is tried again at the
      // next poll rather than losing that version (BUGS-2 §10).
      const bytes = await readBytes(this.#t.pdfDir, this.#t.pdfName, MAX_PDF_BYTES).catch(() => null);
      if (bytes) {
        this.#hashed = pdf;
        events.push({ type: 'pdf', sha: await sha256(bytes) });
      }
    }
    return events;
  }
}

// ---------------------------------------------------------------- the page's side

/** Messages between the page and poll-worker.js. */
export type ToWorker =
  | { type: 'start'; pdfDir: FsDir; pdfName: string; folderName: string; interval: number }
  | { type: 'poll' } | { type: 'resync' } | { type: 'pause' } | { type: 'resume' } | { type: 'stop' };
export type FromWorker = { type: 'events'; events: PollEvent[] } | { type: 'error'; message: string };

export interface PollerOptions {
  interval?: number;
  /** Makes the worker; null or throwing: poll on the page. Only given when the handles are real browser handles. */
  worker?: (() => Worker) | null;
  /** Where the browser's FileSystemObserver is, when it has one and the handles are real. */
  observer?: (new (cb: (records: unknown[]) => void) => { observe(h: unknown, o?: unknown): Promise<void>; disconnect(): void }) | null;
  onError?: (e: unknown) => void;
}

/** Runs PollCore every second, in a worker or on the page, and hands its events to `onEvents`. */
export class Poller {
  readonly #t: PollTarget;
  readonly #on: (events: PollEvent[]) => void;
  readonly #o: PollerOptions;
  #worker: Worker | null = null;
  #core: PollCore | null = null;
  #timer: ReturnType<typeof setInterval> | null = null;
  #busy = false;
  #again = false;
  #paused = false;
  #observer: { disconnect(): void } | null = null;

  constructor(t: PollTarget, onEvents: (events: PollEvent[]) => void, o: PollerOptions = {}) {
    this.#t = t;
    this.#on = onEvents;
    this.#o = o;
  }

  get inWorker(): boolean { return this.#worker !== null; }

  async start(): Promise<void> {
    const interval = this.#o.interval ?? POLL_MS;
    if (this.#o.worker) {
      try {
        const w = this.#o.worker();
        w.onmessage = (e: MessageEvent<FromWorker>) => {
          if (e.data.type === 'events') { if (!this.#paused) this.#on(e.data.events); }
          else this.#o.onError?.(new Error(e.data.message));
        };
        w.onerror = (e) => this.#o.onError?.(e);
        w.postMessage({ type: 'start', ...this.#t, interval } satisfies ToWorker);
        this.#worker = w;
      } catch (e) {
        this.#o.onError?.(e);
        this.#worker = null;
      }
    }
    if (!this.#worker) {
      this.#core = new PollCore(this.#t);
      await this.#core.resync();
      this.#timer = setInterval(() => void this.pollNow(), interval);
    }
    this.#watch();
  }

  /** Polls at once (an observer record, or the page became visible). */
  async pollNow(): Promise<void> {
    if (this.#paused) return;
    if (this.#worker) { this.#worker.postMessage({ type: 'poll' } satisfies ToWorker); return; }
    if (!this.#core) return;
    if (this.#busy) { this.#again = true; return; }
    this.#busy = true;
    try {
      do {
        this.#again = false;
        const events = await this.#core.poll();
        if (events.length && !this.#paused) this.#on(events);
      } while (this.#again && !this.#paused);
    } catch (e) {
      this.#o.onError?.(e);
    } finally {
      this.#busy = false;
    }
  }

  /** Stops reporting (during a round start, which moves files about). */
  async pause(): Promise<void> {
    this.#paused = true;
    this.#worker?.postMessage({ type: 'pause' } satisfies ToWorker);
    while (this.#busy) await new Promise(r => setTimeout(r, 10));
  }

  /** Starts reporting again from the files as they are now. */
  async resume(): Promise<void> {
    if (this.#worker) {
      this.#worker.postMessage({ type: 'resync' } satisfies ToWorker);
      this.#worker.postMessage({ type: 'resume' } satisfies ToWorker);
    } else {
      await this.#core?.resync();
    }
    this.#paused = false;
  }

  /** Takes the files as they are now as seen (after a restore, which the app reloads from anyway). */
  async resync(): Promise<void> {
    if (this.#worker) this.#worker.postMessage({ type: 'resync' } satisfies ToWorker);
    else await this.#core?.resync();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    this.#worker?.postMessage({ type: 'stop' } satisfies ToWorker);
    this.#worker?.terminate();
    this.#worker = null;
    this.#observer?.disconnect();
    this.#observer = null;
    this.#core = null;
  }

  #watch(): void {
    const Observer = this.#o.observer;
    if (!Observer) return;
    try {
      const obs = new Observer(() => void this.pollNow());
      this.#observer = obs;
      // Not recursive: the notes folder and the PDF's folder. Any record (moved and unknown too) means "poll now".
      dirOrNull(this.#t.pdfDir, this.#t.folderName).then(folder => {
        if (folder) obs.observe(folder).catch(() => {});
      }).catch(() => {});
      obs.observe(this.#t.pdfDir).catch(() => {});
    } catch (e) {
      this.#o.onError?.(e);
    }
  }
}
