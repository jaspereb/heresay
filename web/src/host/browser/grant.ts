// Folder access (ARCH-2 §5): the browser's pickers, finding an allowed folder that holds a PDF, the folder picker's
// checks, and permission. Real browser handles are cast to the FsFile/FsDir contract here, in one place.
import type { FsDir, FsEntry, FsFile, FsMode, FsPermission, Pickers, RootRecord } from './contracts.ts';
import { dirOrNull } from './fsutil.ts';

const isPdfName = (name: string) => name.toLowerCase().endsWith('.pdf');
const isAbort = (e: unknown) => typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'AbortError';

interface PickerWindow {
  showOpenFilePicker?(o: unknown): Promise<unknown[]>;
  showDirectoryPicker?(o: unknown): Promise<unknown>;
  launchQueue?: { setConsumer(cb: (params: { files?: readonly unknown[] }) => void): void };
}

/**
 * The browser's own pickers. launchQueue's consumer is set at once (BrowserHost is made synchronously at load), so a
 * PDF opened from File Explorer is never missed; files that arrive before anyone listens wait for onLaunch().
 */
export function browserPickers(w: PickerWindow = globalThis as unknown as PickerWindow): Pickers {
  const waiting: FsFile[][] = [];
  let consumer: ((files: FsFile[]) => void) | null = null;
  try {
    w.launchQueue?.setConsumer((params) => {
      const files = (params.files ?? []).filter(f => (f as FsEntry).kind === 'file') as FsFile[];
      if (!files.length) return;
      if (consumer) consumer(files);
      else waiting.push(files);
    });
  } catch {
    // no launch queue: "Open with" isn't available
  }
  return {
    async openPdf() {
      if (!w.showOpenFilePicker) return null;
      try {
        const [h] = await w.showOpenFilePicker({
          id: 'pdf', types: [{ description: 'PDF', accept: { 'application/pdf': ['.pdf'] } }], excludeAcceptAllOption: true,
        });
        return (h as FsFile | undefined) ?? null;
      } catch (e) {
        if (isAbort(e)) return null;
        throw e;
      }
    },
    async folder({ id, startIn }) {
      if (!w.showDirectoryPicker) return null;
      try {
        return (await w.showDirectoryPicker({ id, mode: 'readwrite', startIn })) as FsDir;
      } catch (e) {
        if (isAbort(e)) return null;
        throw e;
      }
    },
    async dropped(items) {
      // Every handle is asked for before the first await: the drop's items stop working once the event is over.
      const asks: Promise<unknown>[] = [];
      for (const item of Array.from(items)) {
        const it = item as DataTransferItem & { getAsFileSystemHandle?(): Promise<unknown> };
        if (it.kind === 'file' && it.getAsFileSystemHandle) asks.push(it.getAsFileSystemHandle().catch(() => null));
      }
      const handles = await Promise.all(asks);
      return handles.filter((h): h is FsFile => !!h && (h as FsEntry).kind === 'file' && isPdfName((h as FsFile).name));
    },
    onLaunch(cb) {
      consumer = cb;
      for (const files of waiting.splice(0)) cb(files);
    },
  };
}

/** The permission a handle has now, never asking. A handle the browser can't check counts as 'prompt'. */
export async function permissionOf(h: FsEntry, mode: FsMode = 'readwrite'): Promise<FsPermission> {
  try {
    return await h.queryPermission({ mode });
  } catch {
    return 'prompt';
  }
}

/** An allowed folder that holds the PDF, and the folders from it down to the PDF's folder. */
export interface Placement { root: RootRecord; path: string[] }

/**
 * Finds the allowed folders that hold `pdf` (`resolve()`), and picks one: granted permission first, then the one
 * nearest the PDF (ARCH-2 §5.2).
 */
export async function findRoot(roots: readonly RootRecord[], pdf: FsFile): Promise<Placement | null> {
  const found: (Placement & { granted: boolean })[] = [];
  for (const root of roots) {
    let names: string[] | null = null;
    try { names = await root.handle.resolve(pdf); } catch { names = null; }
    if (!names || names.length === 0) continue;
    found.push({ root, path: names.slice(0, -1), granted: (await permissionOf(root.handle)) === 'granted' });
  }
  found.sort((a, b) => Number(b.granted) - Number(a.granted) || a.path.length - b.path.length);
  const best = found[0];
  return best ? { root: best.root, path: best.path } : null;
}

/**
 * Looks for `pdf` inside `dir` when resolve() says no (handles from different pickers): breadth first, at most 6
 * levels and 5,000 entries, by name, then isSameEntry. Returns the folders down to the PDF's folder, or null.
 */
export async function searchFor(dir: FsDir, pdf: FsFile, maxDepth = 6, maxEntries = 5000): Promise<string[] | null> {
  let seen = 0;
  let level: { dir: FsDir; path: string[] }[] = [{ dir, path: [] }];
  for (let depth = 0; depth <= maxDepth && level.length; depth++) {
    const nextLevel: typeof level = [];
    for (const { dir: d, path } of level) {
      try {
        for await (const [name, entry] of d.entries()) {
          if (++seen > maxEntries) return null;
          if (entry.kind === 'file') {
            if (name === pdf.name && (await entry.isSameEntry(pdf).catch(() => false))) return path;
          } else if (depth < maxDepth) {
            nextLevel.push({ dir: entry, path: [...path, name] });
          }
        }
      } catch {
        continue; // a folder we can't list
      }
    }
    level = nextLevel;
  }
  return null;
}

/** The folder at `path` below `root`, or null when any part has gone. */
export async function walkTo(root: FsDir, path: readonly string[]): Promise<FsDir | null> {
  let d: FsDir | null = root;
  for (const name of path) {
    d = await dirOrNull(d, name);
    if (!d) return null;
  }
  return d;
}

/** Where `pdf` sits inside `dir`: resolve(), else the search. */
export async function placeIn(dir: FsDir, pdf: FsFile): Promise<string[] | null> {
  let names: string[] | null = null;
  try { names = await dir.resolve(pdf); } catch { names = null; }
  if (names && names.length > 0) return names.slice(0, -1);
  return searchFor(dir, pdf);
}
