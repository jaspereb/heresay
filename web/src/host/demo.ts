// Host for the browser demo (/demo/): everything lives in memory, so a reload starts again. No microphone, no
// network beyond this site's own files, nothing leaves the tab.
//
// What the demo's files look like to the UI:
// - session() opens the sample, "Riverbend grant application.pdf", in round 1 with three unsent notes (SPEC §10).
// - read()/write() work like the Mac app's file.read/file.write, with the same checks (E_INVALID, E_ROUND, E_HASH,
//   E_TOO_LARGE), so a UI bug shows up here too.
// - Writing notes.json with a new send.seq wakes the demo agent (demo-agent.ts). About 1.5 s later it writes
//   agent.json and emits 'agentChanged'. After Make next version it also "rebuilds": 'pdfChanged' follows, and
//   pdfUrl('incoming') is the prepared version 2 holding exactly the accepted changes.
// - startRound() swaps in version 2 like the Mac's round.start.
//
// What the UI should do differently for this host (host.kind === 'demo'):
// - caps.record is false: no microphone; notes are typed. Don't show speech warnings (hello().speech is 'unavailable').
// - Notes have no recordings (audio: null). ▶ uses host.readAloud (local voices only); if it's missing or
//   readAloud.available() is false, show no ▶.
// - The Send button reads "Send to demo agent", and the hint "Click the page to add your own note. Here you type; in
//   the Mac app you speak." Sending copies nothing and shows no "Message copied" sheet: the demo agent just replies.
// - caps.connect and caps.reveal are false: no Connect sheet, no Finder.
import type { AgentFile, NotesFile, TextFile } from '../protocol/types.ts';
import { FORMAT, LIMITS } from '../protocol/types.ts';
import type { AppFile, ConnectInfo, Hello, Host, HostEvents, Prefs, ReadAloud, Recording, Session } from './host.ts';
import { PREF_KEYS, validPref } from './host.ts';
import { respond, type DemoScript } from './demo-agent.ts';

/** samples/riverbend/demo/state.json plus agent-script.json, served as sample/demo.json (scripts/build-web.mjs). */
export interface DemoState {
  pdfName: string;
  v1: { file: string; sha256: string };
  /** Version 2 for each set of accepted changes, keyed like "date-source-v58". */
  v2: Record<string, { file: string; sha256: string }>;
  notes: NotesFile;
  text: TextFile;
  script: DemoScript;
}

export interface DemoOptions {
  /** Where the sample files are, relative to the page. Default "sample/". */
  base?: string;
  /** How long the demo agent "thinks" before it replies (default 1500 ms), and "rebuilds" version 2 (default 1200 ms). */
  replyDelayMs?: number;
  rebuildDelayMs?: number;
  /** Loads the demo state. Default: fetch `${base}demo.json`. */
  loadState?: () => Promise<DemoState>;
  /** Called after Start round N, with N. */
  onRound?: (round: number) => void;
}

const version = typeof __HERESAY_VERSION__ === 'string' ? __HERESAY_VERSION__ : '0.0.0-dev';
const fail = (code: string, text: string) => new Error(`${code}: ${text}`);
const NO_MIC = 'The demo has no microphone. Type your note instead.';

export function createDemoHost(opts: DemoOptions = {}): Host {
  const base = opts.base ?? 'sample/';
  const replyDelay = opts.replyDelayMs ?? 1500;
  const rebuildDelay = opts.rebuildDelayMs ?? 1200;
  const load = opts.loadState ?? (async () => {
    const res = await fetch(`${base}demo.json`);
    if (!res.ok) throw fail('E_IO', `couldn't load the sample (${res.status})`);
    return (await res.json()) as DemoState;
  });

  let state: DemoState | null = null;
  let loading: Promise<DemoState> | null = null;
  const files: Record<AppFile | 'agent', string | null> = { notes: null, text: null, agent: null };
  let round = 1;
  let current = { file: '', sha256: '' };
  let incoming: { file: string; sha256: string } | null = null;
  let agentTimer: ReturnType<typeof setTimeout> | null = null;
  let rebuildTimer: ReturnType<typeof setTimeout> | null = null;
  const listeners = new Map<keyof HostEvents, Set<(d: never) => void>>();

  const emit = <E extends keyof HostEvents>(e: E, data: HostEvents[E]) => {
    for (const cb of [...(listeners.get(e) ?? [])]) {
      try { (cb as (d: HostEvents[E]) => void)(data); } catch (err) { console.error(err); }
    }
  };

  const ready = (): Promise<DemoState> => {
    loading ??= load().then((s) => {
      state = s;
      const notes = { ...s.notes, app: `Heresay ${version}` };
      files.notes = JSON.stringify(notes);
      files.text = JSON.stringify(s.text);
      current = s.v1;
      return s;
    });
    return loading;
  };

  const session = (s: DemoState): Session => ({
    pdfName: s.pdfName,
    pdfPath: s.pdfName,
    folderPath: s.pdfName.replace(/\.pdf$/i, '.heresay'),
    round,
    pdfSha256: current.sha256,
    incomingSha256: incoming?.sha256 ?? null,
    sync: null,
    fallbackFolder: false,
    isSample: true,
    recording: null,
  });

  /** The demo agent wakes after each Send or Make next version (a new send.seq it hasn't finished). */
  const wakeAgent = () => {
    if (agentTimer) clearTimeout(agentTimer);
    agentTimer = setTimeout(() => {
      agentTimer = null;
      if (!state || !files.notes) return;
      const notes = JSON.parse(files.notes) as NotesFile;
      const turn = respond(state.script, notes, files.agent ? (JSON.parse(files.agent) as AgentFile) : null);
      if (!turn) return;
      files.agent = JSON.stringify(turn.agent, null, 1);
      emit('agentChanged', {});
      const next = turn.version ? state.v2[turn.version] : undefined;
      if (next) {
        if (rebuildTimer) clearTimeout(rebuildTimer);
        rebuildTimer = setTimeout(() => {
          rebuildTimer = null;
          incoming = next;
          emit('pdfChanged', { sha256: next.sha256 });
        }, rebuildDelay);
      }
    }, replyDelay);
  };

  const parse = (json: string): Record<string, unknown> => {
    let v: unknown;
    try { v = JSON.parse(json); } catch { throw fail('E_INVALID', "the file isn't valid JSON"); }
    if (!v || typeof v !== 'object' || (v as { format?: unknown }).format !== FORMAT) throw fail('E_INVALID', 'format must be 1');
    return v as Record<string, unknown>;
  };

  const readAloud = createReadAloud();

  const host: Host = {
    kind: 'demo',
    caps: { record: false, connect: false, reveal: false },
    async hello(): Promise<Hello> {
      return { version, macOS: null, locale: globalThis.navigator?.language || 'en-US', speech: 'unavailable',
        firstRun: true, claudeDesktopInstalled: false, prefs: readPrefs() };
    },
    async session() { return session(await ready()); },
    // The demo only ever shows the sample. Opening the sample again starts the demo again.
    async openPanel() {},
    async openSample() { globalThis.location?.reload(); },
    pdfUrl: (which) => `${base}${which === 'current' ? current.file || 'v1.pdf' : incoming?.file ?? 'no-new-version.pdf'}`,
    async read(name) {
      await ready();
      return files[name];
    },
    async write(name, json) {
      const s = await ready();
      if (json.length > (name === 'text' ? LIMITS.textJsonBytes : LIMITS.jsonBytes)) throw fail('E_TOO_LARGE', `${name}.json is too large`);
      const v = parse(json);
      if (name === 'notes') {
        const n = v as unknown as NotesFile;
        if (n.round?.n !== round) throw fail('E_ROUND', `notes.json is for round ${n.round?.n}, not round ${round}`);
        if (n.review?.id !== s.notes.review.id) throw fail('E_INVALID', 'review.id must not change');
      } else if ((v as unknown as TextFile).pdfSha256 !== current.sha256) {
        throw fail('E_HASH', "text.json isn't for this version's PDF");
      }
      files[name] = json;
      if (name === 'notes') {
        const n = v as unknown as NotesFile;
        const done = files.agent ? (JSON.parse(files.agent) as AgentFile) : null;
        if (n.send && !(done?.round === round && done.finished && done.finished.send >= n.send.seq)) wakeAgent();
      }
    },
    async writeCrop(noteId, png) {
      if (!/^n-[0-9a-z]{8}$/.test(noteId) || png.length > 3 * 1024 * 1024) throw fail('E_INVALID', 'bad crop');
      // The demo agent reads no pictures, so crops aren't kept.
    },
    async startRound(notesJson, textJson) {
      await ready();
      if (!incoming) throw fail('E_PDF_CHANGED', 'there is no new version');
      const notes = parse(notesJson) as unknown as NotesFile;
      const text = parse(textJson) as unknown as TextFile;
      if (text.pdfSha256 !== incoming.sha256) throw fail('E_PDF_CHANGED', "text.json isn't for the new version");
      if (notes.round?.n !== round + 1) throw fail('E_INVALID', `the new notes.json must be for round ${round + 1}`);
      if (agentTimer) { clearTimeout(agentTimer); agentTimer = null; }
      round += 1;
      current = incoming;
      incoming = null;
      files.notes = notesJson;
      files.text = textJson;
      files.agent = null;
      opts.onRound?.(round);
      return session(state!);
    },
    record: () => Promise.reject(fail('E_NO_MIC', NO_MIC)),
    stopRecording: (): Promise<Recording> => Promise.reject(fail('E_NOT_RECORDING', NO_MIC)),
    async cancelRecording() {},
    async transcribe() {},
    audioUrl: () => '',
    async copy(text) {
      // Best effort: the clipboard can refuse (no user gesture, or a browser setting), and the demo doesn't need it.
      try { await globalThis.navigator?.clipboard?.writeText(text); } catch { /* ignored */ }
    },
    async reveal() {},
    async openSettings() {},
    async connectInfo(): Promise<ConnectInfo> {
      const helperPath = '/Applications/Heresay.app/Contents/MacOS/heresay-mcp';
      return {
        helperPath,
        canConnect: false,
        claudeCode: `claude mcp add --transport stdio --scope user heresay -- "${helperPath}"`,
        codex: `codex mcp add heresay -- "${helperPath}"`,
        mcpJson: JSON.stringify({ mcpServers: { heresay: { command: helperPath, args: [] } } }, null, 2),
      };
    },
    addToClaudeDesktop: () => Promise.reject(fail('E_NO_CLAUDE', 'Download Heresay for Mac to connect Claude Desktop.')),
    async moveToApplications() {},
    async setPref(key, value) {
      if (!validPref(key, value)) throw fail('E_INVALID', `bad pref ${key}`);
      try { globalThis.localStorage?.setItem(`heresay.${key}`, JSON.stringify(value)); } catch { /* storage refused: this tab only */ }
    },
    on(e, cb) {
      let set = listeners.get(e);
      if (!set) listeners.set(e, (set = new Set()));
      const fn = cb as (d: never) => void;
      set.add(fn);
      return () => { set.delete(fn); };
    },
    ...(readAloud ? { readAloud } : {}),
  };
  return host;
}

/** The demo's prefs, from localStorage (the browser keeps them for this site only). Bad values are left out. */
function readPrefs(): Prefs {
  const out: Record<string, unknown> = {};
  for (const key of PREF_KEYS) {
    try {
      const raw = globalThis.localStorage?.getItem(`heresay.${key}`);
      if (raw == null) continue;
      const v: unknown = JSON.parse(raw);
      if (validPref(key, v)) out[key] = v;
    } catch { /* unreadable: unset */ }
  }
  return out as Prefs;
}

/** ▶ for the demo: speechSynthesis with a voice on this device. Never a network voice, which would send the note's
 *  text to a server. English voices first, since the sample is in English. Undefined where there is no speechSynthesis. */
function createReadAloud(): ReadAloud | undefined {
  const synth = globalThis.speechSynthesis;
  if (!synth || typeof globalThis.SpeechSynthesisUtterance !== 'function') return undefined;
  let voice: SpeechSynthesisVoice | null = null;
  const pickVoice = (): SpeechSynthesisVoice | null => {
    const local = synth.getVoices().filter((v) => v.localService);
    const lang = (globalThis.navigator?.language || 'en-US').toLowerCase();
    const en = local.filter((v) => v.lang.toLowerCase().startsWith('en'));
    return en.find((v) => v.lang.toLowerCase() === lang) ?? en.find((v) => v.lang.toLowerCase() === 'en-us')
      ?? en.find((v) => v.default) ?? en[0] ?? null;
  };
  let found: Promise<boolean> | null = null;
  const available = (): Promise<boolean> => {
    found ??= new Promise<boolean>((resolve) => {
      voice = pickVoice();
      if (voice) { resolve(true); return; }
      // Voices load late in some browsers: wait for them, but not for long.
      const settle = () => { voice = pickVoice(); resolve(voice !== null); };
      synth.addEventListener('voiceschanged', settle, { once: true });
      setTimeout(settle, 1500);
    });
    return found;
  };
  return {
    available,
    async speak(text) {
      if (!(await available()) || !voice) return;
      synth.cancel();
      const u = new SpeechSynthesisUtterance(text);
      u.voice = voice;
      u.lang = voice.lang;
      await new Promise<void>((resolve) => {
        u.onend = () => resolve();
        u.onerror = () => resolve();
        synth.speak(u);
      });
    },
    stop() { synth.cancel(); },
  };
}
