// A stand-in BrowserHost for the UI's end-to-end tests (ARCH-2 §19 W-B): the demo host's review, files and agent,
// dressed as the browser app. Every BrowserFiles call is logged and answered from a config the test sets before the
// page loads (page.addInitScript → window.stubConfig). It touches no folder, no microphone and no speech engine:
// recording is a timer and the words come from the config. Bundled only into the test build (web/e2e/browser/build.mjs).
import { createDemoHost, type DemoState } from '../../src/host/demo.ts';
import type {
  BrowserFiles, BrowserSupport, FolderChoice, Hello, Host, HostEvents, Opening, OpenNeed, RecentReview, Recording, Session, SpeechStatus,
} from '../../src/host/host.ts';

export interface StubConfig {
  support?: Partial<BrowserSupport>;
  /** The review the page address names, when session() can't open it, and what it needs. */
  current?: { opening: Opening; need: OpenNeed } | null;
  recent?: RecentReview[];
  /** What pickPdf() returns. Default: the sample grant application. */
  pick?: Opening | null;
  /** What needs() answers, by key (default 'open'). After allow() or chooseFolder() says 'open', it answers 'open'. */
  needs?: Record<string, OpenNeed>;
  allow?: 'open' | 'denied';
  /** chooseFolder()'s answers, one per call; the last repeats. */
  chooseFolder?: FolderChoice[];
  sample?: Opening | null;
  installable?: boolean;
  install?: 'accepted' | 'dismissed' | 'unavailable';
  /** ms after load when onUpdate fires; absent: never. */
  updateAfterMs?: number;
  speech?: SpeechStatus;
  /** installSpeech(): 'ready' or 'unavailable' after 'downloading'. */
  speechInstall?: 'ready' | 'unavailable';
  /** How long installSpeech() stays 'downloading'. Default 300 ms. */
  speechInstallMs?: number;
  /** The words a recording gives; null: none (a failed transcript). */
  transcript?: string | null;
  /** After a take, emit speech 'unavailable' with reason 'no-words'. */
  noWords?: boolean;
  silent?: boolean;
  recordError?: string;
  /** The mic's name in level events. */
  device?: string;
  copyFails?: boolean;
  /** write() fails with this message (e.g. "E_NO_ACCESS: …") until allow() says 'open'. */
  writeError?: string;
  /** Where the review's PDF is, inside the allowed folder. */
  where?: string[];
  /** onLaunch fires with this opening after load. */
  launch?: Opening;
  /** hello().firstRun: the microphone primer shows before the first recording. */
  firstRun?: boolean;
  /** session() gives null even with ?r= (the start screen then asks current()). */
  noSession?: boolean;
  /** Note 3 holds a take cut off when the page closed; the host hands it back (recordingStopped, 'closing'). */
  recover?: boolean;
}

export interface StubCall { fn: string; args: unknown[] }

declare global {
  interface Window { stubConfig?: StubConfig; stubLog?: StubCall[]; stubDirty?: () => boolean }
}

const SAMPLE: Opening = { key: 'aaaaaaaaaaaa', pdfName: 'riverbend-grant.pdf', where: ['my-project', 'grants'] };

/** A short silent WAV, so ▶ has something real to play. */
function silentWav(ms: number): Blob {
  const rate = 8000, n = Math.round((rate * ms) / 1000);
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const str = (o: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, 'data'); v.setUint32(40, n * 2, true);
  return new Blob([buf], { type: 'audio/wav' });
}

export function createStubBrowserHost(cfg: StubConfig = {}): Host {
  const log: StubCall[] = (window.stubLog = window.stubLog ?? []);
  const note = (fn: string, ...args: unknown[]) => { log.push({ fn, args: JSON.parse(JSON.stringify(args)) as unknown[] }); };
  const RECOVER_ID = 'n-sampl3s3-1';
  const demo = createDemoHost({
    replyDelayMs: 300, rebuildDelayMs: 300,
    async loadState() {
      const st = (await (await fetch('sample/demo.json')).json()) as DemoState;
      if (cfg.recover) {
        const n = st.notes.notes[2];
        if (n) { n.audio = { id: RECOVER_ID, durationMs: 0, silent: false }; n.transcript = { text: '', state: 'pending', edited: false, engine: null, locale: null }; }
      }
      return st;
    },
  });
  const listeners = new Map<keyof HostEvents, Set<(d: never) => void>>();
  const emit = <E extends keyof HostEvents>(e: E, d: HostEvents[E]) => {
    for (const cb of [...(listeners.get(e) ?? [])]) (cb as (x: HostEvents[E]) => void)(d);
  };
  const key = new URLSearchParams(location.search).get('r');
  const where = cfg.where ?? SAMPLE.where;
  const opened = new Set<string>();
  let writeError = cfg.writeError ?? null;
  let speech: SpeechStatus = cfg.speech ?? 'ready';
  let folderCalls = 0;
  let recovered = false;
  let rec: { id: string; started: number; timer: ReturnType<typeof setInterval> } | null = null;
  const support: BrowserSupport = { ok: true, missing: [], framed: false, installed: false, tested: true, mac: false, ...cfg.support };

  const asBrowser = (s: Session): Session => {
    const pdfName = 'riverbend-grant.pdf';
    const dir = where.join('/');
    return { ...s, pdfName, pdfPath: `${dir}/${pdfName}`, folderPath: `${dir}/riverbend-grant.heresay`, sync: null, fallbackFolder: false, isSample: false };
  };

  const files: BrowserFiles = {
    support: () => support,
    async current() { note('current'); return key && cfg.current ? cfg.current : null; },
    async recent() { note('recent'); return cfg.recent ?? []; },
    async pickPdf() { note('pickPdf'); return cfg.pick === undefined ? SAMPLE : cfg.pick; },
    async dropped(items) { note('dropped', items.length); return items.length ? (cfg.pick === undefined ? SAMPLE : cfg.pick) : null; },
    onLaunch(cb) {
      note('onLaunch');
      const launch = cfg.launch;
      if (!launch) return () => {};
      const t = setTimeout(() => cb(launch), 50);
      return () => clearTimeout(t);
    },
    async openRecent(k) { note('openRecent', k); return cfg.recent?.find((r) => r.key === k) ?? null; },
    async forget(k) { note('forget', k); if (cfg.recent) cfg.recent = cfg.recent.filter((r) => r.key !== k); },
    async needs(o) { note('needs', o.key); return opened.has(o.key) ? 'open' : cfg.needs?.[o.key] ?? 'open'; },
    async allow(o) {
      note('allow', o.key);
      const r = cfg.allow ?? 'open';
      if (r === 'open') { opened.add(o.key); writeError = null; }
      return r;
    },
    async chooseFolder(o) {
      note('chooseFolder', o.key);
      const list = cfg.chooseFolder ?? ['open'];
      const r = list[Math.min(folderCalls++, list.length - 1)] ?? 'open';
      if (r === 'open') opened.add(o.key);
      return r;
    },
    async sample() { note('sample'); return cfg.sample === undefined ? SAMPLE : cfg.sample; },
    open(o) { note('open', o); location.assign(`./?r=${o.key}`); },
    close() { note('close'); location.assign('./'); },
    newWindow() { note('newWindow'); },
    onInstallable(cb) { note('onInstallable'); if (cfg.installable) setTimeout(() => cb(true), 0); return () => {}; },
    async install() { note('install'); return cfg.install ?? 'accepted'; },
    onUpdate(cb) {
      note('onUpdate');
      if (cfg.updateAfterMs === undefined) return () => {};
      const t = setTimeout(cb, cfg.updateAfterMs);
      return () => clearTimeout(t);
    },
    applyUpdate() { note('applyUpdate'); },
    async installSpeech() {
      note('installSpeech');
      speech = 'downloading';
      emit('speech', { status: 'downloading' });
      setTimeout(() => { speech = cfg.speechInstall ?? 'ready'; emit('speech', { status: speech }); }, cfg.speechInstallMs ?? 300);
    },
  };

  const host: Host = {
    ...demo,
    kind: 'browser',
    caps: { record: true, connect: true, reveal: false },
    readAloud: undefined,
    browser: files,
    // The browser UI shows the primer until the pref says it has (SPEC-2 §4.10), so without firstRun it's already shown.
    async hello(): Promise<Hello> { const h = await demo.hello(); return { ...h, speech, firstRun: !!cfg.firstRun, claudeDesktopInstalled: false, prefs: { ...h.prefs, ...(cfg.firstRun ? {} : { primerShown: true }) } }; },
    async session() {
      if (!key || cfg.noSession) return null;
      const s = await demo.session();
      return s && asBrowser(s);
    },
    async startRound(n, t) { return asBrowser(await demo.startRound(n, t)); },
    async write(name, json) {
      if (writeError) throw new Error(writeError);
      return demo.write(name, json);
    },
    async pdfData(which) {
      note('pdfData', which);
      const res = await fetch(demo.pdfUrl(which));
      return new Uint8Array(await res.arrayBuffer());
    },
    async audioSrc(id) { note('audioSrc', id); return URL.createObjectURL(silentWav(400)); },
    setDirty(fn) { window.stubDirty = fn ?? undefined; },
    async copy(text) {
      note('copy', text);
      if (cfg.copyFails) throw new Error('E_UNSUPPORTED: the browser refused the clipboard');
    },
    async record(id) {
      note('record', id);
      if (cfg.recordError) throw new Error(cfg.recordError);
      const started = Date.now();
      const timer = setInterval(() => emit('level', { dbfs: cfg.silent ? -90 : -18 - Math.random() * 10, device: cfg.device }), 50);
      rec = { id, started, timer };
    },
    async stopRecording(): Promise<Recording> {
      note('stopRecording');
      if (!rec) throw new Error('E_INVALID: not recording');
      clearInterval(rec.timer);
      const r: Recording = { audioId: rec.id, durationMs: Date.now() - rec.started, peakDbfs: cfg.silent ? -90 : -12, silent: !!cfg.silent };
      rec = null;
      if (cfg.noWords && !r.silent) setTimeout(() => { speech = 'unavailable'; emit('speech', { status: 'unavailable', reason: 'no-words' }); }, 20);
      return r;
    },
    async cancelRecording() { note('cancelRecording'); if (rec) clearInterval(rec.timer); rec = null; },
    async transcribe(id) {
      note('transcribe', id);
      const text = cfg.transcript === undefined ? 'Change the closing date to 14 March.' : cfg.transcript;
      setTimeout(() => emit('transcript', { audioId: id, text, engine: 'browser-on-device', locale: 'en-US', ...(text === null ? { error: 'failed' as const } : {}) }), 40);
    },
    async reveal() { throw new Error('E_UNSUPPORTED: reveal'); },
    async openSettings() { throw new Error('E_UNSUPPORTED: settings'); },
    async connectInfo() { throw new Error('E_UNSUPPORTED: connect info'); },
    on(e, cb) {
      let set = listeners.get(e);
      if (!set) { set = new Set(); listeners.set(e, set); }
      set.add(cb as (d: never) => void);
      // The take cut off last time is handed back once the review listens for it.
      if (e === 'recordingStopped' && cfg.recover && !recovered) {
        recovered = true;
        setTimeout(() => emit('recordingStopped', { recording: { audioId: RECOVER_ID, durationMs: 4200, peakDbfs: -14, silent: false }, reason: 'closing' }), 0);
      }
      const off = demo.on(e, cb);
      return () => { set.delete(cb as (d: never) => void); off(); };
    },
  };
  return host;
}
