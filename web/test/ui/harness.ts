// A pretend Mac host for testing the UI's Mac-only parts in a browser: recording, transcripts, the Connect sheet,
// "Message copied", the start screen, menu commands and the notices. web/e2e/mac.spec.ts bundles this with esbuild and
// serves it beside the demo, so it can use the demo's sample files and PDF.js.
//
// Query parameters: ?start (no document: the start screen), ?firstRun, ?mic=denied|none, ?quiet (the mic hears
// nothing), ?speech=<status>, ?claude=0 (Claude Desktop not installed), ?apps=0 (not in Applications),
// ?micMs=<ms> (the mic takes that long to start, as when macOS asks), ?words=<ms> (transcripts take that long),
// ?prefs=<json> (what hello() says was remembered), ?pdf=<file in sample/>&sha=<its SHA-256> (another PDF, as a new
// review with no notes).
// Tests drive it through window.__host: emit(event, data), setAgent(json), copied, calls, prefs, failSaves(on),
// flush() (what the app calls before closing), recording() (the take the "mic" is recording, if any), listeners().
import type { AgentFile, NotesFile } from '../../src/protocol/types.ts';
import type { AppFile, ConnectInfo, Host, HostEvents, Prefs, Recording, Session, SpeechStatus } from '../../src/host/host.ts';
import { startApp } from '../../src/main.ts';

interface DemoState { pdfName: string; v1: { file: string; sha256: string }; v2: Record<string, { file: string; sha256: string }>; notes: NotesFile; text: unknown }

const q = new URLSearchParams(location.search);
const listeners = new Map<string, Set<(d: never) => void>>();
const files: Record<AppFile | 'agent', string | null> = { notes: null, text: null, agent: null };
let state: DemoState | null = null;
let round = 1;
let incoming: { file: string; sha256: string } | null = null;
let level: ReturnType<typeof setInterval> | null = null;
let recording: { audioId: string; started: number } | null = null;
const copied: string[] = [];
const calls: string[] = [];
const prefs: Prefs = q.has('prefs') ? JSON.parse(q.get('prefs')!) as Prefs : {};
let failSaves = false;
let flush: (() => Promise<void>) | null = null;

function emit<E extends keyof HostEvents>(e: E, d: HostEvents[E]): void {
  for (const cb of [...(listeners.get(e) ?? [])]) (cb as (x: HostEvents[E]) => void)(d);
}

async function ready(): Promise<DemoState> {
  if (state) return state;
  state = (await (await fetch('sample/demo.json')).json()) as DemoState;
  if (q.has('pdf')) state.v1 = { file: q.get('pdf')!, sha256: q.get('sha') ?? '' };
  else {
    files.notes = JSON.stringify(state.notes);
    files.text = JSON.stringify(state.text);
  }
  return state;
}

function session(s: DemoState): Session {
  return {
    pdfName: s.pdfName, pdfPath: `/Volumes/Example/Grants/${s.pdfName}`, folderPath: '/Volumes/Example/Grants/Riverbend grant application.heresay',
    round, pdfSha256: round === 1 ? s.v1.sha256 : incoming?.sha256 ?? s.v1.sha256, incomingSha256: incoming?.sha256 ?? null,
    sync: q.get('sync') ?? 'iCloud Drive', fallbackFolder: q.has('fallback'), isSample: false, recording: null,
  };
}

const fail = (code: string) => new Error(`${code}: test`);

const host: Host = {
  kind: 'mac',
  caps: { record: true, connect: true, reveal: true },
  async hello() {
    return { version: '0.1.0', macOS: '26.1', locale: 'en-US', speech: (q.get('speech') ?? 'ready') as SpeechStatus,
      firstRun: q.has('firstRun'), claudeDesktopInstalled: q.get('claude') !== '0', prefs: { ...prefs } };
  },
  async session() { return q.has('start') ? null : session(await ready()); },
  async openPanel() { calls.push('openPanel'); },
  async openSample() { calls.push('openSample'); },
  pdfUrl: (which) => `sample/${which === 'current' ? q.get('pdf') ?? 'v1.pdf' : incoming?.file ?? 'none.pdf'}`,
  async read(name) { await ready(); return files[name]; },
  async write(name, json) { if (failSaves) throw fail('E_IO'); files[name] = json; },
  async writeCrop() {},
  async startRound(notes, text) {
    await ready();
    round += 1;
    files.notes = notes; files.text = text; files.agent = null;
    const s = session(state!);
    s.pdfSha256 = incoming!.sha256; s.incomingSha256 = null;
    incoming = null;
    return s;
  },
  async record(audioId) {
    if (q.get('mic') === 'denied') throw fail('E_MIC_DENIED');
    if (q.get('mic') === 'none') throw fail('E_NO_MIC');
    if (q.has('micMs')) await new Promise((r) => setTimeout(r, Number(q.get('micMs'))));
    recording = { audioId, started: Date.now() };
    let t = 0;
    level = setInterval(() => {
      t++;
      emit('level', { dbfs: q.has('quiet') ? -80 : -30 + 18 * Math.sin(t / 3) * Math.sin(t / 7), device: 'MacBook Pro Microphone' });
    }, 50);
  },
  async stopRecording(): Promise<Recording> {
    if (!recording) throw fail('E_NOT_RECORDING');
    if (level) clearInterval(level);
    const r = { audioId: recording.audioId, durationMs: Date.now() - recording.started, peakDbfs: q.has('quiet') ? -80 : -12, silent: q.has('quiet') };
    recording = null;
    return r;
  },
  async cancelRecording() { if (level) clearInterval(level); recording = null; },
  async transcribe(audioId) {
    setTimeout(() => emit('transcript', { audioId, text: q.has('quiet') ? '' : 'The budget table needs a total row.', engine: 'test', locale: 'en-US' }),
      Number(q.get('words') ?? 400));
  },
  audioUrl: () => '',
  async copy(text) { copied.push(text); },
  async reveal() { calls.push('reveal'); },
  async openSettings(pane) { calls.push(`openSettings:${pane}`); },
  async connectInfo(): Promise<ConnectInfo> {
    const helperPath = '/Applications/Heresay.app/Contents/MacOS/heresay-mcp';
    return { helperPath, canConnect: q.get('apps') !== '0',
      claudeCode: `claude mcp add --transport stdio --scope user heresay -- "${helperPath}"`,
      codex: `codex mcp add heresay -- "${helperPath}"`,
      mcpJson: JSON.stringify({ mcpServers: { heresay: { command: helperPath, args: [] } } }, null, 2) };
  },
  async addToClaudeDesktop() { calls.push('addToClaudeDesktop'); },
  async moveToApplications() { calls.push('moveToApplications'); },
  async setPref(key, value) { calls.push(`setPref:${key}=${String(value)}`); (prefs as Record<string, unknown>)[key] = value; },
  setFlush(fn) { flush = fn; },
  on(e, cb) {
    let set = listeners.get(e);
    if (!set) listeners.set(e, (set = new Set()));
    const fn = cb as (d: never) => void;
    set.add(fn);
    return () => { set.delete(fn); };
  },
};

declare global {
  interface Window { __host: { emit: typeof emit; setAgent(a: AgentFile | string): void; newVersion(key: string): void; copied: string[]; calls: string[];
    notes(): NotesFile | null; prefs: Prefs; failSaves(on: boolean): void; flush(): Promise<boolean>; recording(): string | null;
    listeners(): number } }
}
window.__host = {
  emit,
  setAgent(a) { files.agent = typeof a === 'string' ? a : JSON.stringify(a); emit('agentChanged', {}); },
  newVersion(key) { incoming = state!.v2[key] ?? null; if (incoming) emit('pdfChanged', { sha256: incoming.sha256 }); },
  copied,
  calls,
  notes: () => (files.notes ? JSON.parse(files.notes) as NotesFile : null),
  prefs,
  failSaves(on) { failSaves = on; },
  async flush() { if (!flush) return false; await flush(); return true; },
  recording: () => recording?.audioId ?? null,
  listeners: () => [...listeners.values()].reduce((n, set) => n + set.size, 0),
};

void startApp(host);
