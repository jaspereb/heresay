// BrowserHost (ARCH-2 §4): the Host for the installable browser app. Files go through the File System Access subset in
// contracts.ts, so OPFS, the Node shim and the in-memory fake can stand in for a real folder. Recording and speech come
// from W-C's AudioCapture and Speech. entry-browser.ts constructs it with no arguments, synchronously at load.
import type {
  AppFile, BrowserFiles, BrowserSupport, ConnectInfo, FolderChoice, Hello, Host, HostEvents, OpenNeed, Opening, PrefKey,
  Prefs, RecentReview, Recording, Session, SpeechStatus,
} from '../host.ts';
import { PREF_KEYS, validPref } from '../host.ts';
import type {
  AudioCapture, BrowserHostDeps, FsDir, FsFile, HandleStore, Pickers, ReviewRecord, RootRecord, Speech, SpeechResult,
} from './contracts.ts';
import {
  BACKUP_DELAY_MS, MAX_PDF_BYTES, PREF_PREFIX, RECENT_SHOWN, RECORD_KEY, REVIEW_PARAM, SPEECH_ENGINE, lockForReview,
} from './names.ts';
import { Backups } from './backup.ts';
import { BrowserFolder, folderNameFor, isAudioId } from './folder.ts';
import { Checker } from './checker.ts';
import { Poller, type PollEvent, type PollerOptions } from './poll.ts';
import { ReviewLocks, defaultLocks, holdLock, type LockManagerLike } from './locks.ts';
import { browserPickers, findRoot, permissionOf, placeIn, walkTo } from './grant.ts';
import { idbHandleStore, newRecordKey } from './handles.ts';
import { createAudioCapture } from './audio.ts';
import { createSpeech } from './speech.ts';
import { fail, fileOrNull, readBytes, sha256, writeBytes, type WriteOptions } from './fsutil.ts';
import { decodeNotesLenient } from '../../core/validate.ts';

const VERSION = typeof __HERESAY_VERSION__ === 'string' ? __HERESAY_VERSION__ : '0.0.0-dev';
const SAMPLE_NAME = 'Riverbend grant application.pdf';
const UPDATE_EVERY_MS = 6 * 60 * 60 * 1000;
const AGENT_HASH_BYTES = 64 * 1024 * 1024;

type Listener = (d: unknown) => void;

interface InstallPrompt extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}
/** The parts of ServiceWorkerRegistration and ServiceWorkerContainer used here. */
export interface SwRegistration {
  waiting: { postMessage(m: unknown): void } | null;
  installing: { state: string; addEventListener(t: 'statechange', cb: () => void): void } | null;
  update(): Promise<unknown>;
  addEventListener(t: 'updatefound', cb: () => void): void;
}
export interface SwContainer {
  controller: unknown;
  register(url: string, o: { scope: string }): Promise<SwRegistration>;
  addEventListener(t: 'controllerchange', cb: () => void): void;
}

/** What BrowserHost takes from the page. All of it defaults to the real browser; tests replace parts (the second
 *  constructor argument, which only tests pass). */
export interface BrowserEnv {
  version: string;
  locks: LockManagerLike;
  /** The origin's private file system, for backups. null: no backups. */
  opfs: (() => Promise<FsDir>) | null;
  /** The page address's query (?r=…). */
  search: () => string;
  /** Loads another page of the app (relative URL). */
  navigate: (url: string) => void;
  reload: () => void;
  openWindow: (url: string) => void;
  storage: Pick<Storage, 'getItem' | 'setItem'> | null;
  /** Makes the poll worker; null polls on the page. Only used with real browser handles. */
  pollWorker: (() => Worker) | null;
  observer: PollerOptions['observer'];
  /** Page events: visibilitychange, pagehide, beforeunload, beforeinstallprompt, appinstalled. */
  events: Pick<EventTarget, 'addEventListener'> | null;
  visible: () => boolean;
  serviceWorker: SwContainer | null;
  clipboard: ((text: string) => Promise<void>) | null;
  /** The sample PDF's bytes (the app's own copy, ./sample/riverbend.pdf). */
  sample: () => Promise<Uint8Array>;
  persist: (() => Promise<boolean>) | null;
  support: () => BrowserSupport;
  blobUrl: (bytes: Uint8Array, type: string) => string;
  locale: () => string;
  write: WriteOptions;
  log: (message: string) => void;
}

const g = globalThis as unknown as {
  navigator?: Navigator & { locks?: LockManagerLike; userAgentData?: { brands?: { brand: string }[]; platform?: string } };
  location?: Location; window?: Window; document?: Document; localStorage?: Storage;
  FileSystemHandle?: unknown; FileSystemObserver?: PollerOptions['observer']; Worker?: typeof Worker;
};

/** The browser checks of SPEC-2 §4.2. */
export function browserSupport(): BrowserSupport {
  const w = g.window as (Window & Record<string, unknown>) | undefined;
  const nav = g.navigator;
  const missing: string[] = [];
  if (!w || typeof w.showDirectoryPicker !== 'function') missing.push('showDirectoryPicker');
  if (!w || typeof w.showOpenFilePicker !== 'function') missing.push('showOpenFilePicker');
  if (typeof indexedDB === 'undefined') missing.push('indexedDB');
  if (typeof MediaRecorder === 'undefined') missing.push('MediaRecorder');
  if (!w?.isSecureContext) missing.push('isSecureContext');
  if (!w?.matchMedia?.('(pointer: fine)').matches) missing.push('pointer: fine');
  let framed = false;
  try { framed = !!w && w.top !== w.self; } catch { framed = true; }
  const brands = nav?.userAgentData?.brands?.map(b => b.brand) ?? [];
  const ua = nav?.userAgent ?? '';
  return {
    ok: missing.length === 0,
    missing,
    framed,
    installed: !!w?.matchMedia?.('(display-mode: standalone)').matches,
    tested: brands.some(b => b === 'Google Chrome' || b === 'Microsoft Edge') || (brands.length === 0 && /Edg\/|Chrome\//.test(ua)),
    mac: nav?.userAgentData?.platform === 'macOS' || /Macintosh|Mac OS X/.test(ua),
  };
}

function defaultEnv(): BrowserEnv {
  const nav = g.navigator;
  const hasRealHandles = typeof g.FileSystemHandle === 'function';
  return {
    version: VERSION,
    locks: defaultLocks(),
    opfs: nav?.storage?.getDirectory ? () => nav.storage.getDirectory() as unknown as Promise<FsDir> : null,
    search: () => g.location?.search ?? '',
    navigate: (url) => g.location?.assign(url),
    reload: () => g.location?.reload(),
    openWindow: (url) => { g.window?.open(url, '_blank', 'noopener'); },
    storage: g.localStorage ?? null,
    pollWorker: hasRealHandles && g.Worker ? () => new Worker('poll-worker.js', { type: 'module', name: 'heresay-poll' }) : null,
    observer: hasRealHandles ? g.FileSystemObserver ?? null : null,
    events: g.window ?? null,
    visible: () => g.document?.visibilityState !== 'hidden',
    serviceWorker: (nav?.serviceWorker as unknown as SwContainer | undefined) ?? null,
    clipboard: nav?.clipboard ? (t) => nav.clipboard.writeText(t) : null,
    sample: async () => new Uint8Array(await (await fetch('./sample/riverbend.pdf')).arrayBuffer()),
    persist: nav?.storage?.persist ? () => nav.storage.persist() : null,
    support: browserSupport,
    blobUrl: (bytes, type) => URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type })),
    locale: () => nav?.language ?? 'en-US',
    write: {},
    log: (m) => console.warn(m),
  };
}

/** The open review: its record, folder, and the things that watch it. */
interface Open {
  record: ReviewRecord;
  root: RootRecord;
  folder: BrowserFolder;
  poller: Poller;
  checker: Checker;
  agentSha: string | null;
  reportedPdf: string | null;
  send: string;
}

export class BrowserHost implements Host {
  readonly kind = 'browser' as const;
  readonly caps = { record: true, connect: true, reveal: false };
  readonly browser: BrowserFiles;

  readonly #env: BrowserEnv;
  readonly #pickers: Pickers;
  readonly #handles: HandleStore;
  readonly #audio: AudioCapture;
  readonly #speech: Speech;
  readonly #now: () => number;
  readonly #backups: Backups | null;
  readonly #locks: ReviewLocks;
  readonly #listeners = new Map<keyof HostEvents, Set<Listener>>();
  #open: Open | null = null;
  #pending: { opening: Opening; need: OpenNeed } | null | undefined;
  #recording: string | null = null;
  #recovered: HostEvents['recordingStopped'][] = [];
  /** The words each take gave as it was recorded, for transcribe(id). */
  readonly #words = new Map<string, Promise<SpeechResult>>();
  #speechStatus: Promise<SpeechStatus> | null = null;
  #backupTimer: ReturnType<typeof setTimeout> | null = null;
  #inFlight = 0;
  #flush: (() => Promise<void>) | null = null;
  #dirty: (() => boolean) | null = null;
  #launched: Opening[] = [];
  readonly #launchCbs = new Set<(o: Opening) => void>();
  #installPrompt: InstallPrompt | null = null;
  readonly #installCbs = new Set<(yes: boolean) => void>();
  readonly #updateCbs = new Set<() => void>();
  #registration: SwRegistration | null = null;
  #updateWaiting = false;
  #applying = false;
  #updateTimer: ReturnType<typeof setInterval> | null = null;

  constructor(deps: BrowserHostDeps = {}, env: Partial<BrowserEnv> = {}) {
    this.#env = { ...defaultEnv(), ...env };
    this.#pickers = deps.pickers ?? browserPickers();
    this.#handles = deps.handles ?? idbHandleStore();
    this.#audio = deps.audio ?? createAudioCapture();
    this.#speech = deps.speech ?? createSpeech();
    this.#now = deps.now ?? Date.now;
    this.#backups = this.#env.opfs ? new Backups(this.#env.opfs, this.#env.log) : null;
    this.#locks = new ReviewLocks(this.#env.locks);

    this.#pickers.onLaunch((files) => void this.#launch(files));
    this.#audio.onLevel((dbfs, device) => this.#emit('level', device ? { dbfs, device } : { dbfs }));
    this.#audio.onEnded((reason) => void this.#ended(reason));
    this.#speech.onStatus((status, reason) => this.#emit('speech', reason ? { status, reason } : { status }));
    this.#listenToPage();
    this.#registerServiceWorker();
    this.browser = this.#browserFiles();
  }

  // ---------------------------------------------------------------- events

  on<E extends keyof HostEvents>(e: E, cb: (d: HostEvents[E]) => void): () => void {
    let set = this.#listeners.get(e);
    if (!set) this.#listeners.set(e, (set = new Set()));
    set.add(cb as Listener);
    if (e === 'recordingStopped') this.#deliverRecovered();
    return () => { set.delete(cb as Listener); };
  }

  #emit<E extends keyof HostEvents>(e: E, d: HostEvents[E]): void {
    for (const cb of [...(this.#listeners.get(e) ?? [])]) {
      try { cb(d); } catch (err) { this.#env.log(String(err)); }
    }
  }

  // ---------------------------------------------------------------- hello and the session

  async hello(): Promise<Hello> {
    let firstRun = false;
    try {
      firstRun = (await this.#handles.meta('firstRun')) !== false;
      if (firstRun) await this.#handles.setMeta('firstRun', false);
    } catch { /* storage refused */ }
    return {
      version: this.#env.version, macOS: null, locale: this.#env.locale(), speech: await this.#speechReady(), firstRun,
      claudeDesktopInstalled: false, prefs: this.#prefs(),
    };
  }

  /** speech.status(), asked once before anything listens (W-C). */
  #speechReady(): Promise<SpeechStatus> {
    this.#speechStatus ??= this.#speech.status().catch(() => 'unavailable' as const);
    return this.#speechStatus;
  }

  /** The review named by ?r=, opened, or null with the reason kept for browser.current(). */
  async session(): Promise<Session | null> {
    if (this.#open) return this.#session(this.#open);
    const key = new URLSearchParams(this.#env.search()).get(REVIEW_PARAM);
    if (!key || !RECORD_KEY.test(key)) { this.#pending = null; return null; }
    const record = await this.#handles.review(key);
    if (!record) { this.#pending = null; return null; }
    const result = await this.#tryOpen(record);
    if ('need' in result) {
      this.#pending = { opening: await this.#opening(record), need: result.need };
      return null;
    }
    this.#pending = null;
    return this.#session(result.open);
  }

  async #tryOpen(record: ReviewRecord): Promise<{ open: Open } | { need: OpenNeed }> {
    const place = await this.#place(record);
    if ('need' in place) return place;
    const { root, pdfDir } = place;
    if (!(await this.#locks.takeKey(record.key))) return { need: 'busy' };
    // The review id's lock too, before opening can change the folder (finish a round start, sweep swap files): another
    // window may have the same review open under another record (BUGS-2 §7).
    const known = (await BrowserFolder.peekReviewId(pdfDir, record.pdfName)) ?? record.reviewId;
    if (known && !(await this.#locks.takeReviewId(known))) {
      this.#locks.releaseAll();
      return { need: 'busy' };
    }
    const appName = `Heresay ${this.#env.version}`;
    let folder: BrowserFolder;
    try {
      folder = await BrowserFolder.open(pdfDir, record.pdfName, {
        appName, backups: this.#backups, identity: identityOf(root.key, record.path, folderNameFor(record.pdfName)),
        reviewId: record.reviewId, now: this.#now, write: this.#env.write,
      });
    } catch (e) {
      this.#locks.releaseAll();
      const code = e instanceof Error ? e.message.split(':')[0] : '';
      if (code === 'E_NO_ACCESS') return { need: 'allow' };
      if (code === 'E_NOT_FOUND') return { need: 'missing' };
      throw e;
    }
    if (folder.reviewId !== known && !(await this.#locks.takeReviewId(folder.reviewId))) {
      this.#locks.releaseAll();
      return { need: 'busy' };
    }
    record.reviewId = folder.reviewId;
    record.rootKey = root.key;
    record.lastOpened = this.#now();
    await this.#handles.putReview(record).catch(() => {});

    const real = isRealHandle(folder.pdfDir);
    const open: Open = {
      record, root, folder, agentSha: null, reportedPdf: null, send: '',
      checker: new Checker({
        folder: () => folder.currentDir(),
        pdf: () => ({ dir: folder.pdfDir, name: folder.pdfName }),
        writable: () => !folder.readOnly,
      }, { appName, now: this.#now, onError: (e) => this.#env.log(`check.json: ${String(e)}`) }),
      poller: new Poller({ pdfDir: folder.pdfDir, pdfName: folder.pdfName, folderName: folder.name },
        (events) => void this.#polled(events), {
          worker: real ? this.#env.pollWorker : null,
          observer: real ? this.#env.observer : null,
          onError: (e) => this.#env.log(`poll: ${String(e)}`),
        }),
    };
    this.#open = open;
    // Only now, holding the review's lock: another window could have been writing these.
    await folder.removeSwapLeftovers().catch(() => []);
    open.agentSha = await this.#agentSha(folder);
    open.send = await this.#sendState(folder);
    const live = await this.#liveSha(folder);
    open.reportedPdf = live !== null && live !== folder.roundSha ? live : null;
    await this.#recoverTakes(open);
    await open.poller.start();
    await open.checker.now();
    void this.#persistOnce();
    this.#scheduleBackup(0);
    return { open };
  }

  /** The PDF's folder for a record, or what's needed first. */
  async #place(record: ReviewRecord): Promise<{ root: RootRecord; pdfDir: FsDir } | { need: OpenNeed }> {
    const roots = await this.#handles.roots();
    let root = roots.find(r => r.key === record.rootKey) ?? null;
    if (!root) {
      const found = await findRoot(roots, record.pdfHandle);
      if (!found) return { need: 'folder' };
      root = found.root;
      record.rootKey = root.key;
      record.path = found.path;
      await this.#handles.putReview(record).catch(() => {});
    }
    const perm = await permissionOf(root.handle);
    if (perm === 'prompt') return { need: 'allow' };
    if (perm === 'denied') return { need: 'folder' };
    let pdfDir: FsDir | null;
    try {
      pdfDir = await walkTo(root.handle, record.path);
    } catch (e) {
      if (e instanceof Error && e.message.startsWith('E_NO_ACCESS')) return { need: 'allow' };
      return { need: 'missing' };
    }
    if (!pdfDir || !(await fileOrNull(pdfDir, record.pdfName).catch(() => null))) return { need: 'missing' };
    return { root, pdfDir };
  }

  #session(open: Open): Session {
    const { record, root, folder } = open;
    const where = [root.name, ...record.path];
    return {
      pdfName: record.pdfName,
      pdfPath: [...where, record.pdfName].join('/'),
      folderPath: [...where, folder.name].join('/'),
      round: folder.round,
      pdfSha256: folder.roundSha,
      incomingSha256: open.reportedPdf,
      sync: null,
      fallbackFolder: false,
      isSample: record.isSample,
      recording: null,
    };
  }

  #need(): Open {
    if (!this.#open) throw fail('E_NOT_FOUND', 'no review is open');
    return this.#open;
  }

  // ---------------------------------------------------------------- what this host doesn't do

  async openPanel(): Promise<void> { throw fail('E_UNSUPPORTED', 'the browser app opens PDFs from its start screen'); }
  async openSample(): Promise<void> { throw fail('E_UNSUPPORTED', 'the browser app opens the sample from its start screen'); }
  async reveal(): Promise<void> { throw fail('E_UNSUPPORTED', "a web page can't show a folder"); }
  async openSettings(_pane: 'microphone' | 'speech'): Promise<void> { throw fail('E_UNSUPPORTED', "a web page can't open the computer's settings"); }
  async addToClaudeDesktop(): Promise<void> { throw fail('E_UNSUPPORTED', 'no Claude Desktop connection in the browser app'); }
  async moveToApplications(): Promise<void> { throw fail('E_UNSUPPORTED', 'only the Mac app moves itself'); }
  pdfUrl(_which: 'current' | 'incoming'): string { throw fail('E_UNSUPPORTED', 'the browser app loads PDFs with pdfData()'); }
  audioUrl(_audioId: string): string { throw fail('E_UNSUPPORTED', 'the browser app plays recordings with audioSrc()'); }

  async connectInfo(): Promise<ConnectInfo> {
    return { helperPath: '', canConnect: false, claudeCode: '', codex: '', mcpJson: '' };
  }

  // ---------------------------------------------------------------- files

  async pdfData(which: 'current' | 'incoming'): Promise<Uint8Array> {
    const { folder } = this.#need();
    return which === 'current' ? folder.currentPdf() : folder.livePdf();
  }

  async read(name: AppFile | 'agent'): Promise<string | null> {
    return this.#need().folder.read(name);
  }

  async write(name: AppFile, json: string): Promise<void> {
    const open = this.#need();
    await this.#tracked(() => open.folder.write(name, json));
    this.#scheduleBackup();
    if (name === 'text') {
      // Quotes are checked against text.json: "text.json is missing" and the quote lines change with it (BUGS-2 §6).
      open.checker.request();
    } else {
      // After a Send or Make next version (send.seq or send.next changed), the check reports the new step.
      const send = sendKey(json);
      if (send !== open.send) {
        open.send = send;
        open.checker.request();
      }
    }
  }

  async writeCrop(noteId: string, pngBase64: string): Promise<void> {
    const open = this.#need();
    await this.#tracked(() => open.folder.writeCrop(noteId, pngBase64));
    this.#scheduleBackup();
  }

  async startRound(notesJson: string, textJson: string): Promise<Session> {
    const open = this.#need();
    if (this.#recording) throw fail('E_RECORDING', 'stop recording first');
    await open.poller.pause();
    try {
      await this.#tracked(() => open.folder.startRound(notesJson, textJson));
    } finally {
      open.reportedPdf = null;
      open.agentSha = await this.#agentSha(open.folder);
      open.send = await this.#sendState(open.folder);
      await open.poller.resume();
      // The poller starts again from the PDF as it is now, so a rebuild during the round start is reported here.
      await this.#recheckPdf(open);
    }
    open.checker.forget();
    await open.checker.now();
    this.#scheduleBackup(0);
    return this.#session(open);
  }

  async #tracked<T>(fn: () => Promise<T>): Promise<T> {
    this.#inFlight++;
    try { return await fn(); } finally { this.#inFlight--; }
  }

  // ---------------------------------------------------------------- watching

  async #polled(events: PollEvent[]): Promise<void> {
    const open = this.#open;
    if (!open) return;
    for (const ev of events) {
      if (ev.type === 'gone') {
        if (await open.folder.restoreFromBackup()) {
          // The app reloads everything after a restore, so a restored agent.json isn't reported separately.
          await open.poller.resync();
          open.agentSha = await this.#agentSha(open.folder);
          this.#emit('folderRestored', {});
          await this.#recheckPdf(open);
          open.checker.forget();
          open.checker.request();
        } else if (await open.folder.remake()) {
          // No backup to restore from: the folder is made again with what doesn't come from the page, and the page
          // writes notes.json (and text.json) from what it holds, as the Mac app ends up doing.
          await open.poller.resync();
          open.agentSha = await this.#agentSha(open.folder);
          this.#emit('folderRestored', {});
          await this.#recheckPdf(open);
          open.checker.forget();
          open.checker.request();
        }
        return;
      }
      if (ev.type === 'agent') {
        const sha = await this.#agentSha(open.folder);
        if (sha !== open.agentSha) {
          open.agentSha = sha;
          this.#emit('agentChanged', {});
          open.checker.request();
          this.#scheduleBackup();
        }
      } else if (ev.sha === open.folder.roundSha) {
        open.reportedPdf = null;
      } else if (ev.sha !== open.reportedPdf) {
        open.reportedPdf = ev.sha;
        this.#emit('pdfChanged', { sha256: ev.sha });
        open.checker.request();
      }
    }
  }

  async #agentSha(folder: BrowserFolder): Promise<string | null> {
    try {
      const bytes = await readBytes(await folder.currentDir(), 'agent.json', AGENT_HASH_BYTES);
      return bytes ? await sha256(bytes) : null;
    } catch {
      return 'unreadable';
    }
  }

  /** Hashes the live PDF and reports it when it isn't this round's and hasn't been reported yet. */
  async #recheckPdf(open: Open): Promise<void> {
    const live = await this.#liveSha(open.folder);
    if (live === null || live === open.folder.roundSha) {
      open.reportedPdf = null;
    } else if (live !== open.reportedPdf) {
      open.reportedPdf = live;
      this.#emit('pdfChanged', { sha256: live });
      open.checker.request();
    }
  }

  async #liveSha(folder: BrowserFolder): Promise<string | null> {
    try {
      const bytes = await readBytes(folder.pdfDir, folder.pdfName, MAX_PDF_BYTES);
      return bytes ? await sha256(bytes) : null;
    } catch {
      return null;
    }
  }

  async #sendState(folder: BrowserFolder): Promise<string> {
    try { return sendKey((await folder.read('notes')) ?? ''); } catch { return ''; }
  }

  #scheduleBackup(delay = BACKUP_DELAY_MS): void {
    if (!this.#backups || !this.#open) return;
    if (this.#backupTimer) clearTimeout(this.#backupTimer);
    this.#backupTimer = setTimeout(() => {
      this.#backupTimer = null;
      this.#open?.folder.backup().catch((e) => this.#env.log(`backup: ${String(e)}`));
    }, delay);
  }

  async #persistOnce(): Promise<void> {
    if (!this.#env.persist) return;
    try {
      if ((await this.#handles.meta('persistAsked')) === true) return;
      await this.#handles.setMeta('persistAsked', true);
      await this.#env.persist();
    } catch { /* the browser decides */ }
  }

  // ---------------------------------------------------------------- recording and speech

  async record(audioId: string): Promise<void> {
    const open = this.#need();
    if (!isAudioId(audioId)) throw fail('E_INVALID', 'bad audio id');
    if (this.#recording) throw fail('E_BUSY', 'already recording');
    if (open.folder.readOnly) throw fail('E_READ_ONLY', 'these notes are from a newer Heresay; update Heresay to change them');
    await this.#speechReady();
    const track = await this.#audio.start(audioId, open.folder.reviewId);
    this.#recording = audioId;
    try { this.#speech.listen(audioId, track); } catch (e) { this.#env.log(`speech: ${String(e)}`); }
  }

  async stopRecording(): Promise<Recording> {
    const open = this.#need();
    const take = await this.#audio.stop();
    this.#recording = null;
    // The words come from the recogniser that listened to this take; transcribe(id) hands them over.
    this.#words.set(take.audioId, this.#speech.finish(take.audioId, !take.recording.silent)
      .catch((): SpeechResult => ({ text: null, locale: this.#env.locale(), error: 'failed' })));
    await this.#tracked(() => open.folder.writeAudio(take.audioId, take.ext, take.bytes));
    await this.#audio.clear(take.audioId).catch(() => {});
    this.#scheduleBackup();
    return take.recording;
  }

  async cancelRecording(): Promise<void> {
    const id = this.#recording;
    this.#recording = null;
    if (id) this.#speech.cancel(id);
    await this.#audio.cancel();
  }

  /** A take stopped by itself (5:00 or the mic went away): save it and tell the page. */
  async #ended(reason: 'cap' | 'device'): Promise<void> {
    if (!this.#recording) return;
    try {
      const recording = await this.stopRecording();
      this.#emit('recordingStopped', { recording, reason });
    } catch (e) {
      this.#env.log(`recording: ${String(e)}`);
    }
  }

  /** The words for a saved take, as a 'transcript' event: the ones heard while it was recorded, or, when there were
   *  none for want of the speech pack and the pack is here now, from the file. */
  async transcribe(audioId: string): Promise<void> {
    const { folder } = this.#need();
    if (!isAudioId(audioId)) throw fail('E_INVALID', 'bad audio id');
    const live = this.#words.get(audioId);
    this.#words.delete(audioId);
    const fromFile = async (): Promise<SpeechResult> => {
      const audio = await folder.audio(audioId);
      if (!audio) throw fail('E_NOT_FOUND', `no recording ${audioId}`);
      return this.#speech.transcribeFile(audio.bytes, audio.contentType === 'audio/webm' ? 'webm' : 'm4a');
    };
    if (!live && !(await folder.hasAudio(audioId))) throw fail('E_NOT_FOUND', `no recording ${audioId}`);
    void (async (): Promise<SpeechResult> => {
      const heard = live ? await live : null;
      if (heard && !(heard.error === 'no-model' && (await this.#speech.status()) === 'ready')) return heard;
      return fromFile();
    })()
      .catch((): SpeechResult => ({ text: null, locale: this.#env.locale(), error: 'failed' }))
      .then((r) => this.#emit('transcript', transcriptEvent(audioId, r)));
  }

  async audioSrc(audioId: string): Promise<string | null> {
    const audio = await this.#need().folder.audio(audioId);
    return audio ? this.#env.blobUrl(audio.bytes, audio.contentType) : null;
  }

  /** Takes a closed page or a crash cut off: written to audio/, then handed to the store as recordingStopped
   *  {reason: 'closing'} once it listens (ARCH-2 §10.5). A take already saved only had its chunks left over. */
  async #recoverTakes(open: Open): Promise<void> {
    if (open.folder.readOnly) return;
    let takes: Awaited<ReturnType<AudioCapture['leftovers']>> = [];
    try { takes = await this.#audio.leftovers(open.folder.reviewId); } catch (e) { this.#env.log(`recovery: ${String(e)}`); }
    for (const take of takes) {
      try {
        const saved = await open.folder.hasAudio(take.audioId);
        if (!saved) await open.folder.writeAudio(take.audioId, take.ext, take.bytes);
        await this.#audio.clear(take.audioId);
        if (!saved) this.#recovered.push({ recording: take.recording, reason: 'closing' });
      } catch (e) {
        this.#env.log(`recovery: ${String(e)}`);
      }
    }
    if (this.#listeners.get('recordingStopped')?.size) this.#deliverRecovered();
  }

  #deliverRecovered(): void {
    if (!this.#recovered.length) return;
    const recovered = this.#recovered.splice(0);
    setTimeout(() => { for (const r of recovered) this.#emit('recordingStopped', r); }, 0);
  }

  // ---------------------------------------------------------------- the page

  async copy(text: string): Promise<void> {
    if (!this.#env.clipboard) throw fail('E_CLIPBOARD', "the browser didn't allow copying");
    try { await this.#env.clipboard(text); } catch { throw fail('E_CLIPBOARD', "the browser didn't allow copying"); }
  }

  async setPref<K extends PrefKey>(key: K, value: NonNullable<Prefs[K]>): Promise<void> {
    if (!validPref(key, value)) throw fail('E_INVALID', `bad pref ${String(key)}`);
    try { this.#env.storage?.setItem(PREF_PREFIX + key, JSON.stringify(value)); } catch { /* storage full or off */ }
  }

  #prefs(): Prefs {
    const out: Record<string, unknown> = {};
    for (const key of PREF_KEYS) {
      try {
        const raw = this.#env.storage?.getItem(PREF_PREFIX + key);
        if (raw == null) continue;
        const v: unknown = JSON.parse(raw);
        if (validPref(key, v)) out[key] = v;
      } catch { /* ignore */ }
    }
    return out as Prefs;
  }

  setFlush(fn: (() => Promise<void>) | null): void { this.#flush = fn; }
  setDirty(fn: (() => boolean) | null): void { this.#dirty = fn; }

  #listenToPage(): void {
    const ev = this.#env.events;
    if (!ev) return;
    const flush = () => { void this.#flush?.().catch(() => {}); };
    ev.addEventListener('visibilitychange', () => {
      if (this.#env.visible()) void this.#open?.poller.pollNow();
      else flush();
    });
    ev.addEventListener('pagehide', flush);
    ev.addEventListener('beforeunload', (e) => {
      const unsaved = (this.#dirty?.() ?? false) || this.#recording !== null || this.#inFlight > 0;
      flush();
      if (unsaved) {
        e.preventDefault();
        (e as BeforeUnloadEvent).returnValue = '';
      }
    });
    ev.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      this.#installPrompt = e as InstallPrompt;
      for (const cb of this.#installCbs) cb(true);
    });
    ev.addEventListener('appinstalled', () => {
      this.#installPrompt = null;
      for (const cb of this.#installCbs) cb(false);
    });
  }

  /** sw.js with scope ./, checked for updates at load and every 6 hours. A worker installed and waiting → onUpdate;
   *  applyUpdate() tells it to take over, and the page reloads when it has (only then). */
  #registerServiceWorker(): void {
    const sw = this.#env.serviceWorker;
    if (!sw) return;
    sw.addEventListener('controllerchange', () => { if (this.#applying) this.#env.reload(); });
    sw.register('sw.js', { scope: './' }).then((reg) => {
      this.#registration = reg;
      const check = () => { if (reg.waiting && sw.controller) this.#waiting(); };
      const track = () => {
        const w = reg.installing;
        w?.addEventListener('statechange', () => { if (w.state === 'installed') check(); });
      };
      reg.addEventListener('updatefound', track);
      track();
      check();
      void reg.update().catch(() => {});
      this.#updateTimer = setInterval(() => void reg.update().catch(() => {}), UPDATE_EVERY_MS);
    }).catch((e) => this.#env.log(`service worker: ${String(e)}`));
  }

  #waiting(): void {
    this.#updateWaiting = true;
    for (const cb of this.#updateCbs) cb();
  }

  // ---------------------------------------------------------------- the start screen (BrowserFiles)

  async #opening(record: ReviewRecord): Promise<Opening> {
    const root = (await this.#handles.roots()).find(r => r.key === record.rootKey);
    return { key: record.key, pdfName: record.pdfName, where: root ? [root.name, ...record.path] : [] };
  }

  /** A review record for a PDF the user gave: the existing one for the same file, else a new one. */
  async #register(pdf: FsFile, isSample = false, place?: { root: RootRecord; path: string[] }): Promise<Opening> {
    let record: ReviewRecord | null = null;
    for (const r of await this.#handles.reviews()) {
      if (r.pdfName === pdf.name && (await r.pdfHandle.isSameEntry(pdf).catch(() => false))) { record = r; break; }
    }
    const found = place ?? (await findRoot(await this.#handles.roots(), pdf));
    record ??= {
      key: newRecordKey(), rootKey: '', path: [], pdfName: pdf.name, pdfHandle: pdf, reviewId: null,
      lastOpened: this.#now(), isSample,
    };
    if (found) { record.rootKey = found.root.key; record.path = found.path; }
    record.pdfHandle = pdf;
    record.isSample ||= isSample;
    await this.#handles.putReview(record);
    return this.#opening(record);
  }

  async #launch(files: FsFile[]): Promise<void> {
    const pdf = files.find(f => f.name.toLowerCase().endsWith('.pdf'));
    if (!pdf) return;
    try {
      const opening = await this.#register(pdf);
      if (this.#launchCbs.size) for (const cb of this.#launchCbs) cb(opening);
      else this.#launched.push(opening);
    } catch (e) {
      this.#env.log(`open with: ${String(e)}`);
    }
  }

  async #rootFor(dir: FsDir): Promise<RootRecord> {
    for (const r of await this.#handles.roots()) {
      if (await r.handle.isSameEntry(dir).catch(() => false)) return r;
    }
    const root: RootRecord = { key: newRecordKey(), handle: dir, name: dir.name, added: this.#now() };
    await this.#handles.putRoot(root);
    return root;
  }

  async #needs(o: Opening): Promise<OpenNeed> {
    if (this.#open?.record.key === o.key) return 'open';
    const record = await this.#handles.review(o.key);
    if (!record) return 'missing';
    const place = await this.#place(record);
    if ('need' in place) return place.need;
    const release = await holdLock(lockForReview(record.key), this.#env.locks);
    if (!release) return 'busy';
    release();
    return 'open';
  }

  async #recent(): Promise<RecentReview[]> {
    const out: RecentReview[] = [];
    const roots = await this.#handles.roots();
    for (const r of (await this.#handles.reviews()).slice(0, RECENT_SHOWN)) {
      const root = roots.find(x => x.key === r.rootKey);
      let state: RecentReview['state'] = 'allow';
      if (root && (await permissionOf(root.handle)) === 'granted') {
        const dir = await walkTo(root.handle, r.path).catch(() => null);
        state = dir && (await fileOrNull(dir, r.pdfName).catch(() => null)) ? 'ready' : 'missing';
      }
      out.push({ key: r.key, pdfName: r.pdfName, where: root ? [root.name, ...r.path] : [], lastOpened: r.lastOpened, state });
    }
    return out;
  }

  #browserFiles(): BrowserFiles {
    return {
      support: () => this.#env.support(),
      current: async () => {
        if (this.#pending === undefined) await this.session().catch(() => null);
        return this.#pending ?? null;
      },
      recent: () => this.#recent(),
      pickPdf: async () => {
        const pdf = await this.#pickers.openPdf();
        return pdf ? this.#register(pdf) : null;
      },
      dropped: async (items) => {
        const [pdf] = await this.#pickers.dropped(items);
        return pdf ? this.#register(pdf) : null;
      },
      onLaunch: (cb) => {
        this.#launchCbs.add(cb);
        for (const o of this.#launched.splice(0)) cb(o);
        return () => { this.#launchCbs.delete(cb); };
      },
      openRecent: async (key) => {
        const r = await this.#handles.review(key);
        return r ? this.#opening(r) : null;
      },
      forget: async (key) => {
        const record = await this.#handles.review(key);
        await this.#handles.deleteReview(key);
        // The allowed folder goes too when no other review uses it, so old grants don't pile up (SECURITY-2 §7).
        if (!record) return;
        if ((await this.#handles.reviews()).some(r => r.rootKey === record.rootKey)) return;
        await this.#handles.deleteRoot(record.rootKey);
      },
      needs: (o) => this.#needs(o),
      allow: async (o) => {
        const record = await this.#handles.review(o.key);
        const root = record ? (await this.#handles.roots()).find(r => r.key === record.rootKey) : undefined;
        if (!root) return 'denied';
        try {
          return (await root.handle.requestPermission({ mode: 'readwrite' })) === 'granted' ? 'open' : 'denied';
        } catch {
          return 'denied';
        }
      },
      chooseFolder: async (o): Promise<FolderChoice> => {
        const record = await this.#handles.review(o.key);
        if (!record) return 'cancelled';
        const dir = await this.#pickers.folder({ id: 'folder', startIn: record.pdfHandle });
        if (!dir) return 'cancelled';
        const path = await placeIn(dir, record.pdfHandle);
        if (!path) return 'not-inside';
        if ((await permissionOf(dir)) !== 'granted') return 'read-only';
        const root = await this.#rootFor(dir);
        record.rootKey = root.key;
        record.path = path;
        await this.#handles.putReview(record);
        return 'open';
      },
      sample: async () => {
        const dir = await this.#pickers.folder({ id: 'sample', startIn: 'documents' });
        if (!dir || (await permissionOf(dir)) !== 'granted') return null;
        let pdf = await fileOrNull(dir, SAMPLE_NAME);
        if (!pdf) {
          await writeBytes(dir, SAMPLE_NAME, await this.#env.sample(), this.#env.write);
          pdf = await fileOrNull(dir, SAMPLE_NAME);
          if (!pdf) return null;
        }
        return this.#register(pdf, true, { root: await this.#rootFor(dir), path: [] });
      },
      open: (o) => {
        void (async () => {
          const r = await this.#handles.review(o.key).catch(() => null);
          if (r) { r.lastOpened = this.#now(); await this.#handles.putReview(r).catch(() => {}); }
        })().finally(() => this.#env.navigate(`./?${REVIEW_PARAM}=${encodeURIComponent(o.key)}`));
      },
      close: () => {
        void Promise.resolve().then(() => this.#flush?.()).catch(() => {}).finally(() => this.#env.navigate('./'));
      },
      newWindow: () => this.#env.openWindow('./'),
      onInstallable: (cb) => {
        this.#installCbs.add(cb);
        if (this.#installPrompt) cb(true);
        return () => { this.#installCbs.delete(cb); };
      },
      install: async () => {
        const p = this.#installPrompt;
        if (!p) return 'unavailable';
        this.#installPrompt = null;
        await p.prompt();
        const { outcome } = await p.userChoice;
        for (const cb of this.#installCbs) cb(false);
        return outcome;
      },
      onUpdate: (cb) => {
        this.#updateCbs.add(cb);
        if (this.#updateWaiting) cb();
        return () => { this.#updateCbs.delete(cb); };
      },
      applyUpdate: () => {
        const waiting = this.#registration?.waiting;
        if (!waiting) { this.#env.reload(); return; }
        this.#applying = true;
        waiting.postMessage('skipWaiting');
      },
      installSpeech: () => this.#speech.install(),
    };
  }

  // ---------------------------------------------------------------- tests and teardown

  /** Resolves once the open review's check.json has nothing pending. */
  async settled(): Promise<void> {
    await this.#open?.checker.idle();
  }

  /** Stops watching and lets the locks go (the page is going away, or a test is done). */
  dispose(): void {
    this.#open?.poller.stop();
    this.#open?.checker.stop();
    if (this.#backupTimer) clearTimeout(this.#backupTimer);
    if (this.#updateTimer) clearInterval(this.#updateTimer);
    this.#locks.releaseAll();
    this.#open = null;
  }
}

/** "<root key>/<path inside the root>/<name>.heresay": the folder's identity for its backup. */
export function identityOf(rootKey: string, path: readonly string[], folderName: string): string {
  return `${rootKey}/${[...path, folderName].join('/')}`;
}

function isRealHandle(h: unknown): boolean {
  const FSH = g.FileSystemHandle as (abstract new () => object) | undefined;
  return typeof FSH === 'function' && h instanceof FSH;
}

/** send.seq and send.next of a notes.json, as one string to compare. */
function sendKey(json: string): string {
  try {
    const { notes } = decodeNotesLenient(json);
    return notes.send ? `${notes.send.seq}:${notes.send.next}` : '';
  } catch {
    return '';
  }
}

function transcriptEvent(audioId: string, r: SpeechResult): HostEvents['transcript'] {
  const ev: HostEvents['transcript'] = { audioId, text: r.text, engine: SPEECH_ENGINE, locale: r.locale };
  if (r.error) ev.error = r.error;
  return ev;
}
