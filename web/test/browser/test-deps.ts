// What the test app (web/src/entry-browser-test.ts, built only into dist/test-app) passes to BrowserHost (ARCH-2
// §16.1), in one of two modes:
// - OPFS mode (the default): pickers answer with handles in the origin's private file system, which a test names in
//   advance, and the real IndexedDB handle store holds them (OPFS handles always have permission).
// - Real-disk mode, when the test installed the Node shim before the page loaded (web/test/fsa-shim/playwright-fsa.ts,
//   installFsaShim): the same pickers and control, but over a real folder on disk through the shim's handles, and the
//   handle store kept in Node with them.
//
//   new BrowserHost({ ...testDeps(), audio: fakeAudio(o), speech: fakeSpeech(o) })
//
// The test entry exposes testControl() to Playwright (as window.__test, its own name) so a test can lay out a project,
// queue the pickers' answers, and act as the agent by writing files. Never part of the real app.
import type { BrowserHostDeps, FsDir, FsFile, Pickers } from '../../src/host/browser/contracts.ts';
import { idbHandleStore } from '../../src/host/browser/handles.ts';
import { OPFS_BACKUPS } from '../../src/host/browser/names.ts';
import { hasFsaShim, shimHandleStore, shimRoot } from '../fsa-shim/page-fsa.ts';

/** Paths are slash paths inside the origin's private file system (OPFS mode) or the shim's folder (real-disk mode),
 *  e.g. "projects/my-project/grants/review.pdf". */
export interface TestControl {
  /** The next "Open a PDF…" picks this file; null: the user cancels. Answers are used in order. */
  pdf(path: string | null): void;
  /** The next folder picker (folder sheet or sample) picks this folder; null: the user cancels. */
  folder(path: string | null): void;
  /** The next drop holds this PDF. */
  drop(path: string): void;
  /** "Open with" from File Explorer, with this file. */
  launch(path: string): Promise<void>;
  /** What the pickers were asked, in order: 'pdf', 'folder:folder', 'folder:sample'. */
  readonly asked: string[];

  /** Writes a file (making folders), through the browser's own atomic write. */
  write(path: string, data: string | Uint8Array): Promise<void>;
  /** A file's text, or null when it isn't there. */
  read(path: string): Promise<string | null>;
  /** A file's bytes, or null. */
  bytes(path: string): Promise<Uint8Array | null>;
  /** Removes a file or folder (recursive); nothing when it isn't there. */
  remove(path: string): Promise<void>;
  /** Every file under a folder, as paths relative to it, sorted. [] when it isn't there. */
  list(path: string): Promise<string[]>;
  /** Removes everything under the root (projects, and in OPFS mode the backups too). */
  reset(): Promise<void>;
  /** 'opfs' or 'disk' (the Node shim). */
  readonly mode: 'opfs' | 'disk';
  /** The backups in the origin's private file system (always OPFS), as paths under backups/, sorted. */
  backups(): Promise<string[]>;
  /** A backup file's text (path under backups/), or null. */
  readBackup(path: string): Promise<string | null>;
}

const opfs = async (): Promise<FsDir> => (await navigator.storage.getDirectory()) as unknown as FsDir;
const root = (): Promise<FsDir> => (hasFsaShim() ? shimRoot() : opfs());

function split(path: string): string[] {
  const parts = path.split('/').filter(p => p !== '' && p !== '.');
  if (parts.some(p => p === '..')) throw new Error(`bad test path: ${path}`);
  return parts;
}

async function dirAt(path: string, create = false, from = root): Promise<FsDir> {
  let d = await from();
  for (const p of split(path)) d = await d.getDirectoryHandle(p, { create });
  return d;
}

async function fileAt(path: string, create = false): Promise<FsFile> {
  const parts = split(path);
  const name = parts.pop();
  if (!name) throw new Error(`bad test path: ${path}`);
  const d = await dirAt(parts.join('/'), create);
  return d.getFileHandle(name, { create });
}

async function listUnder(dir: () => Promise<FsDir>): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: FsDir, prefix: string): Promise<void> => {
    for await (const [name, e] of d.entries()) {
      if (e.kind === 'file') out.push(prefix + name);
      else await walk(e, `${prefix}${name}/`);
    }
  };
  try { await walk(await dir(), ''); } catch { return []; }
  return out.sort();
}

const pdfs: (string | null)[] = [];
const folders: (string | null)[] = [];
const drops: string[] = [];
const asked: string[] = [];
let consumer: ((files: FsFile[]) => void) | null = null;
const waiting: FsFile[][] = [];

const control: TestControl = {
  pdf: (p) => { pdfs.push(p); },
  folder: (p) => { folders.push(p); },
  drop: (p) => { drops.push(p); },
  launch: async (p) => {
    const files = [await fileAt(p)];
    if (consumer) consumer(files);
    else waiting.push(files);
  },
  asked,
  write: async (p, data) => {
    const w = await (await fileAt(p, true)).createWritable();
    await w.write(data);
    await w.close();
  },
  read: async (p) => {
    try { return await (await (await fileAt(p)).getFile()).text(); } catch { return null; }
  },
  bytes: async (p) => {
    try { return new Uint8Array(await (await (await fileAt(p)).getFile()).arrayBuffer()); } catch { return null; }
  },
  remove: async (p) => {
    const parts = split(p);
    const name = parts.pop();
    if (!name) return;
    try { await (await dirAt(parts.join('/'))).removeEntry(name, { recursive: true }); } catch { /* not there */ }
  },
  list: async (p) => listUnder(() => dirAt(p)),
  get mode() { return hasFsaShim() ? 'disk' as const : 'opfs' as const; },
  backups: () => listUnder(() => dirAt(OPFS_BACKUPS, false, opfs)),
  readBackup: async (p) => {
    const parts = split(p);
    const name = parts.pop();
    if (!name) return null;
    try {
      const d = await dirAt([OPFS_BACKUPS, ...parts].join('/'), false, opfs);
      return await (await (await d.getFileHandle(name)).getFile()).text();
    } catch { return null; }
  },
  reset: async () => {
    const r = await root();
    const names: string[] = [];
    for await (const [name] of r.entries()) names.push(name);
    for (const name of names) await r.removeEntry(name, { recursive: true }).catch(() => {});
  },
};

/** The control the test app hands to Playwright. One per page. */
export function testControl(): TestControl { return control; }

/** Pickers over the test root (OPFS, or the shim's folder), answering from the queues in testControl(). */
export function opfsPickers(): Pickers {
  return {
    async openPdf() {
      asked.push('pdf');
      const p = pdfs.shift();
      return p ? fileAt(p) : null;
    },
    async folder(o) {
      asked.push(`folder:${o.id}`);
      const p = folders.shift();
      return p ? dirAt(p, true) : null;
    },
    async dropped() {
      const p = drops.shift();
      return p ? [await fileAt(p)] : [];
    },
    onLaunch(cb) {
      consumer = cb;
      for (const files of waiting.splice(0)) cb(files);
    },
  };
}

/** BrowserHost's dependencies for the test app: the pickers and, in OPFS mode, the real IndexedDB handle store; in
 *  real-disk mode, the shim's. The test entry adds W-C's fakeAudio() and fakeSpeech(). */
export function testDeps(): BrowserHostDeps {
  return { pickers: opfsPickers(), handles: hasFsaShim() ? shimHandleStore() : idbHandleStore() };
}
