// Shared scaffolding for the browser host's Node tests: an in-memory or real-disk project, scripted pickers, fakes
// for recording, and a BrowserHost wired to all of it. Nothing here opens a microphone or a window.
import { readFileSync } from 'node:fs';
import type {
  AudioCapture, FinishedTake, FsDir, FsEntry, FsFile, FsWritable, Pickers,
} from '../../src/host/browser/contracts.ts';
import { BrowserHost, type BrowserEnv } from '../../src/host/browser/host.ts';
import { memoryHandleStore } from '../../src/host/browser/handles.ts';
import { memoryLocks, type LockManagerLike } from '../../src/host/browser/locks.ts';
import { fakeSpeech, type FakeSpeech } from '../browser-audio/fakes.ts';
import { memoryRoot, type MemDir } from '../fsa-shim/memory.ts';
import { repo } from '../lib/repo.ts';

export const PDF = new Uint8Array(readFileSync(repo('protocol/fixtures/riverbend.pdf')));
/** Another version of the PDF: the same bytes plus a comment line, so it hashes differently. */
export const PDF2 = new Uint8Array([...PDF, ...new TextEncoder().encode('\n% version 2\n')]);
export const FAST_RETRY = { retryMs: [5, 10, 20] } as const;

export const sha256 = async (b: Uint8Array | string): Promise<string> => {
  const bytes = typeof b === 'string' ? new TextEncoder().encode(b) : b;
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>))]
    .map(x => x.toString(16).padStart(2, '0')).join('');
};
export const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

/** Waits until `fn` returns something truthy, or fails after `ms`. */
export async function until<T>(fn: () => Promise<T> | T, ms = 5000, what = 'the condition'): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

/** Pickers that answer from queues the test fills. */
export interface ScriptedPickers extends Pickers {
  pdfs: (FsFile | null)[];
  folders: (FsDir | null)[];
  folderCalls: { id: string; startIn: unknown }[];
  launch(files: FsFile[]): void;
}
export function scriptedPickers(): ScriptedPickers {
  let consumer: ((files: FsFile[]) => void) | null = null;
  const waiting: FsFile[][] = [];
  const p: ScriptedPickers = {
    pdfs: [], folders: [], folderCalls: [],
    async openPdf() { return p.pdfs.shift() ?? null; },
    async folder(o) { p.folderCalls.push(o); return p.folders.shift() ?? null; },
    async dropped() { const f = p.pdfs.shift(); return f ? [f] : []; },
    onLaunch(cb) { consumer = cb; for (const f of waiting.splice(0)) cb(f); },
    launch(files) { if (consumer) consumer(files); else waiting.push(files); },
  };
  return p;
}

/** A recorder stand-in: start() gives a track-like object; stop() gives a few bytes of "audio". Leftovers are
 *  whatever the test puts in `left`. */
export interface FakeCapture extends AudioCapture {
  left: FinishedTake[];
  cleared: string[];
  current: string | null;
  silent: boolean;
  end(reason: 'cap' | 'device'): void;
}
export function fakeCapture(): FakeCapture {
  const ended = new Set<(r: 'cap' | 'device') => void>();
  const c: FakeCapture = {
    left: [], cleared: [], current: null, silent: false,
    async start(audioId) {
      if (c.current) throw new Error('E_BUSY: already recording');
      c.current = audioId;
      return { kind: 'audio', readyState: 'live', id: `track-${audioId}` } as unknown as MediaStreamTrack;
    },
    async stop() {
      const audioId = c.current;
      if (!audioId) throw new Error('E_NOT_RECORDING: nothing is recording');
      c.current = null;
      return { audioId, bytes: new TextEncoder().encode(`tone ${audioId}`), ext: 'webm',
        recording: { audioId, durationMs: 1500, peakDbfs: c.silent ? -90 : -12, silent: c.silent } };
    },
    async cancel() { c.current = null; },
    onLevel() { return () => {}; },
    onEnded(cb) { ended.add(cb); return () => { ended.delete(cb); }; },
    async leftovers() { return c.left.splice(0); },
    async clear(id) { c.cleared.push(id); },
    end(reason) { for (const cb of ended) cb(reason); },
  };
  return c;
}

/** A page's address and navigations, for one host. */
export interface FakePage { search: string; navigations: string[]; logs: string[] }

export interface Rig {
  host: BrowserHost;
  project: FsDir;
  opfs: MemDir;
  pickers: ScriptedPickers;
  audio: FakeCapture;
  speech: FakeSpeech;
  handles: ReturnType<typeof memoryHandleStore>;
  page: FakePage;
  locks: LockManagerLike;
  /** Another window on the same browser profile (same stores and locks). */
  another(search?: string): Rig;
}

export interface RigOptions {
  project?: FsDir;
  opfs?: MemDir;
  handles?: ReturnType<typeof memoryHandleStore>;
  locks?: LockManagerLike;
  search?: string;
  env?: Partial<BrowserEnv>;
}

/** A BrowserHost over a project folder (in memory unless given), with fakes for everything the page would supply. */
export function rig(o: RigOptions = {}): Rig {
  const project = o.project ?? memoryRoot('my-project');
  const opfs = o.opfs ?? memoryRoot('opfs');
  const handles = o.handles ?? memoryHandleStore();
  const locks = o.locks ?? memoryLocks();
  const pickers = scriptedPickers();
  const audio = fakeCapture();
  const speech = fakeSpeech({ status: 'ready' });
  const page: FakePage = { search: o.search ?? '', navigations: [], logs: [] };
  const host = new BrowserHost({ pickers, handles, audio, speech }, {
    version: '2.0.0-test',
    locks,
    opfs: async () => opfs,
    search: () => page.search,
    navigate: (url) => { page.navigations.push(url); },
    reload: () => { page.navigations.push('reload'); },
    openWindow: (url) => { page.navigations.push(`window:${url}`); },
    storage: null,
    pollWorker: null,
    observer: null,
    events: null,
    serviceWorker: null,
    clipboard: null,
    persist: null,
    sample: async () => PDF,
    blobUrl: (bytes, type) => `blob:test/${type}/${bytes.length}`,
    locale: () => 'en-AU',
    write: FAST_RETRY,
    log: (m) => { page.logs.push(m); },
    ...o.env,
  });
  const r: Rig = {
    host, project, opfs, pickers, audio, speech, handles, page, locks,
    another: (search) => rig({ project, opfs, handles, locks, search: search ?? page.search, env: o.env }),
  };
  return r;
}

/** Puts a PDF into the project at a slash path and returns the handle a picker would give for it. */
export async function putPdf(project: FsDir, rel: string, bytes: Uint8Array = PDF): Promise<FsFile> {
  const parts = rel.split('/');
  const name = parts.pop()!;
  let d = project;
  for (const p of parts) d = await d.getDirectoryHandle(p, { create: true });
  const f = await d.getFileHandle(name, { create: true });
  const w = await f.createWritable();
  await w.write(bytes);
  await w.close();
  return f;
}

/** Writes a file at a slash path below `dir` (through the swap file, as an agent's editor might not). */
export async function writeAt(dir: FsDir, rel: string, data: Uint8Array | string): Promise<void> {
  const parts = rel.split('/');
  const name = parts.pop()!;
  let d = dir;
  for (const p of parts) d = await d.getDirectoryHandle(p, { create: true });
  const w = await (await d.getFileHandle(name, { create: true })).createWritable();
  await w.write(data);
  await w.close();
}

/** The text at a slash path below `dir`, or null. */
export async function readAt(dir: FsDir, rel: string): Promise<string | null> {
  const parts = rel.split('/');
  const name = parts.pop()!;
  let d = dir;
  try {
    for (const p of parts) d = await d.getDirectoryHandle(p);
    return await (await (await d.getFileHandle(name)).getFile()).text();
  } catch {
    return null;
  }
}

/** Every file below `dir`, as slash paths, sorted. */
export async function listAll(dir: FsDir, prefix = ''): Promise<string[]> {
  const out: string[] = [];
  for await (const [name, e] of dir.entries()) {
    if (e.kind === 'file') out.push(prefix + name);
    else out.push(...(await listAll(e, `${prefix}${name}/`)));
  }
  return out.sort();
}

/** Opens a review the way the start screen does: pick the PDF, choose the folder, open, then load ?r=. */
export async function openReview(r: Rig, pdf: FsFile, folder: FsDir = r.project) {
  r.pickers.pdfs.push(pdf);
  const opening = (await r.host.browser!.pickPdf())!;
  if ((await r.host.browser!.needs(opening)) === 'folder') {
    r.pickers.folders.push(folder);
    const choice = await r.host.browser!.chooseFolder(opening);
    if (choice !== 'open') throw new Error(`chooseFolder: ${choice}`);
  }
  r.page.search = `?r=${opening.key}`;
  const session = await r.host.session();
  if (!session) throw new Error(`session: ${JSON.stringify(await r.host.browser!.current())}`);
  return { opening, session };
}

// ---------------------------------------------------------------- a folder that dies part way

/** Thrown by a `faulty` handle once its budget of changes has run out: the page "closed" there. */
export class Killed extends Error { constructor() { super('killed'); } }

/** Wraps a folder so that only `budget.left` more changes (create, write, close, remove) happen; the next throws
 *  Killed, as if the page closed at that moment, and so does everything after. A write cut off leaves its swap file. */
export function faulty(dir: FsDir, budget: { left: number; used: number }): FsDir {
  const spend = () => {
    if (budget.left <= 0) throw new Killed();
    budget.left--;
    budget.used++;
  };
  const wrapWritable = (w: FsWritable): FsWritable => ({
    write: async (d) => { spend(); return w.write(d); },
    close: async () => { spend(); return w.close(); },
    abort: async () => { if (budget.left <= 0) throw new Killed(); return w.abort(); },
  });
  const wrapFile = (f: FsFile): FsFile => ({
    kind: 'file', name: f.name,
    isSameEntry: (o) => f.isSameEntry(unwrap(o)),
    queryPermission: (o) => f.queryPermission(o),
    requestPermission: (o) => f.requestPermission(o),
    getFile: () => f.getFile(),
    createWritable: async (o) => { if (budget.left <= 0) throw new Killed(); return wrapWritable(await f.createWritable(o)); },
    [RAW]: f,
  } as FsFile);
  const wrapDir = (d: FsDir): FsDir => ({
    kind: 'directory', name: d.name,
    isSameEntry: (o) => d.isSameEntry(unwrap(o)),
    queryPermission: (o) => d.queryPermission(o),
    requestPermission: (o) => d.requestPermission(o),
    getFileHandle: async (n, o) => { if (o?.create) spend(); return wrapFile(await d.getFileHandle(n, o)); },
    getDirectoryHandle: async (n, o) => { if (o?.create) spend(); return wrapDir(await d.getDirectoryHandle(n, o)); },
    removeEntry: async (n, o) => { spend(); return d.removeEntry(n, o); },
    entries: async function* () {
      for await (const [n, e] of d.entries()) yield [n, e.kind === 'file' ? wrapFile(e) : wrapDir(e)] as [string, FsEntry];
    },
    resolve: (o) => d.resolve(unwrap(o)),
    [RAW]: d,
  } as FsDir);
  return wrapDir(dir);
}
const RAW = Symbol('raw');
const unwrap = (e: FsEntry): FsEntry => ((e as unknown as Record<symbol, FsEntry>)[RAW] ?? e);
