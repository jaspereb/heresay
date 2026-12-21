// Small helpers over the File System Access subset in contracts.ts (ARCH-2 §6): safe reads with a size cap, atomic
// writes through the browser's swap file with "file in use" retries, copy-then-remove moves, and hashing.
// Everything here works the same on a real folder, OPFS, the in-memory fake and the Node shim.
import type { FsDir, FsEntry, FsFile } from './contracts.ts';
import { SWAP_FILE, WRITE_RETRY_MS } from './names.ts';
import { ProtocolError } from '../../core/validate.ts';

export { ProtocolError };

/** "E_CODE: text", as the bridge words its errors (PROTOCOL.md §12). */
export const fail = (code: string, text: string): ProtocolError => new ProtocolError(code, text);

const nameOf = (e: unknown): string => (typeof e === 'object' && e !== null && 'name' in e ? String((e as { name: unknown }).name) : '');
export const isNotFound = (e: unknown): boolean => nameOf(e) === 'NotFoundError';
export const isTypeMismatch = (e: unknown): boolean => nameOf(e) === 'TypeMismatchError';
/** The browser took folder access away (or never gave it). */
export const isNoAccess = (e: unknown): boolean => nameOf(e) === 'NotAllowedError' || nameOf(e) === 'SecurityError';
export const isQuota = (e: unknown): boolean => nameOf(e) === 'QuotaExceededError';

export const NO_ACCESS = (): ProtocolError => fail('E_NO_ACCESS', 'Heresay lost access to the folder');

/** Turns a DOMException from the browser into the bridge's codes. ProtocolErrors pass through. */
export function asProtocol(e: unknown, what: string): ProtocolError {
  if (e instanceof ProtocolError) return e;
  if (isNoAccess(e)) return NO_ACCESS();
  if (isQuota(e)) return fail('E_IO', `the disk is full (${what})`);
  const msg = e instanceof Error ? e.message : String(e);
  return fail('E_IO', `${what}: ${nameOf(e) || 'error'}${msg ? ` (${msg})` : ''}`);
}

export const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

/** The file `name` in `dir`, or null when there is none. Throws E_IO when it's a folder, E_NO_ACCESS without access. */
export async function fileOrNull(dir: FsDir, name: string): Promise<FsFile | null> {
  try {
    return await dir.getFileHandle(name);
  } catch (e) {
    if (isNotFound(e)) return null;
    if (isTypeMismatch(e)) throw fail('E_IO', `${name} is not a regular file`);
    throw asProtocol(e, name);
  }
}

/** The folder `name` in `dir`, or null when there is none (or a file has that name). */
export async function dirOrNull(dir: FsDir, name: string): Promise<FsDir | null> {
  try {
    return await dir.getDirectoryHandle(name);
  } catch (e) {
    if (isNotFound(e) || isTypeMismatch(e)) return null;
    throw asProtocol(e, name);
  }
}

/** What `name` is in `dir`, without making anything. */
export async function kindOf(dir: FsDir, name: string): Promise<'missing' | 'file' | 'directory'> {
  try {
    await dir.getFileHandle(name);
    return 'file';
  } catch (e) {
    if (isTypeMismatch(e)) return 'directory';
    if (isNotFound(e)) return 'missing';
    throw asProtocol(e, name);
  }
}

/**
 * Opens the folders `path` below `dir`, making the ones that are missing. A folder made here must then show up as a
 * folder in its parent's listing, or it's refused with E_IO: Chrome hides links from listings and from opening, but
 * asking for one with create may follow it to a folder the user never allowed (SECURITY-2 §4).
 */
export async function makeDirs(dir: FsDir, path: readonly string[]): Promise<FsDir> {
  let d = dir;
  for (const name of path) d = await openOrMakeDir(d, name);
  return d;
}

async function openOrMakeDir(parent: FsDir, name: string): Promise<FsDir> {
  try {
    return await parent.getDirectoryHandle(name);
  } catch (e) {
    if (isTypeMismatch(e)) throw fail('E_IO', `${name} is a file, not a folder`);
    if (!isNotFound(e)) throw asProtocol(e, name);
  }
  let made: FsDir;
  try {
    made = await parent.getDirectoryHandle(name, { create: true });
  } catch (e) {
    if (isTypeMismatch(e)) throw fail('E_IO', `${name} is a file, not a folder`);
    throw asProtocol(e, name);
  }
  if (!(await listedAsFolder(parent, name))) {
    throw fail('E_IO', `${name} isn't an ordinary folder (it may be a link), so Heresay won't use it`);
  }
  return made;
}

async function listedAsFolder(parent: FsDir, name: string): Promise<boolean> {
  try {
    for await (const [n, entry] of parent.entries()) if (n === name) return entry.kind === 'directory';
  } catch (e) {
    throw asProtocol(e, `couldn't list ${parent.name}`);
  }
  return false;
}

/** A file's bytes, refusing more than `max` before reading any (ARCH-2 §6.2). */
export async function readFileBytes(file: FsFile, max: number): Promise<Uint8Array> {
  let f: File;
  try { f = await file.getFile(); } catch (e) {
    if (isNotFound(e)) throw fail('E_NOT_FOUND', `${file.name} has gone`);
    throw asProtocol(e, file.name);
  }
  if (f.size > max) throw fail('E_TOO_LARGE', `${file.name} is larger than ${max} bytes`);
  try {
    return new Uint8Array(await f.arrayBuffer());
  } catch (e) {
    // The file changed or went between getFile() and reading it.
    if (isNotFound(e) || nameOf(e) === 'NotReadableError') throw fail('E_IO', `${file.name} changed while it was read; try again`);
    throw asProtocol(e, file.name);
  }
}

/** The bytes of `name` in `dir`, or null when it doesn't exist. */
export async function readBytes(dir: FsDir, name: string, max: number): Promise<Uint8Array | null> {
  const f = await fileOrNull(dir, name);
  if (!f) return null;
  try {
    return await readFileBytes(f, max);
  } catch (e) {
    if (e instanceof ProtocolError && e.code === 'E_NOT_FOUND') return null; // gone between the two calls
    throw e;
  }
}

const strictUtf8 = new TextDecoder('utf-8', { fatal: true });
/** UTF-8 text, with an optional byte order mark (TextDecoder drops it). Throws E_IO for anything else. */
export function utf8Text(bytes: Uint8Array, name: string): string {
  try {
    return strictUtf8.decode(bytes);
  } catch {
    throw fail('E_IO', `${name} isn't UTF-8. Write it as UTF-8 (in PowerShell: Set-Content -Encoding utf8).`);
  }
}

export interface WriteOptions {
  /** The waits between tries when closing fails (Windows "file in use"). Tests pass shorter ones. */
  retryMs?: readonly number[];
}

/**
 * Writes `data` to `name` in `dir` atomically: the browser writes `<name>.crswap` and puts it in place on close()
 * (ARCH-2 §6.3). If a step fails, the swap file is dropped and the write tried again with a fresh writable after
 * 200, 400 and 800 ms; then E_IO. A lost permission is E_NO_ACCESS at once.
 */
export async function writeBytes(dir: FsDir, name: string, data: Uint8Array | Blob | string, o: WriteOptions = {}): Promise<void> {
  const waits = o.retryMs ?? WRITE_RETRY_MS;
  let last: unknown;
  for (let attempt = 0; attempt <= waits.length; attempt++) {
    if (attempt > 0) await sleep(waits[attempt - 1]!);
    let handle: FsFile;
    try {
      handle = await dir.getFileHandle(name, { create: true });
    } catch (e) {
      if (isTypeMismatch(e)) throw fail('E_IO', `${name} is a folder`);
      if (isNoAccess(e) || isNotFound(e)) throw asProtocol(e, name); // no access, or the folder itself is gone
      last = e;
      continue;
    }
    let w: Awaited<ReturnType<FsFile['createWritable']>> | null = null;
    try {
      w = await handle.createWritable();
      await w.write(data);
      await w.close();
      return;
    } catch (e) {
      if (w) await w.abort().catch(() => {});
      if (isNoAccess(e)) throw NO_ACCESS();
      last = e;
    }
  }
  throw asProtocol(last, `couldn't save ${name}`);
}

export const writeText = (dir: FsDir, name: string, text: string, o?: WriteOptions): Promise<void> =>
  writeBytes(dir, name, new TextEncoder().encode(text), o);

/** Removes the file (or empty folder) `name` from `dir` if it's there. Never recursive: a recursive remove could
 *  follow a link or junction out of the folder (SECURITY-2 §5). */
export async function removeIfThere(dir: FsDir, name: string): Promise<void> {
  try {
    await dir.removeEntry(name);
  } catch (e) {
    if (isNotFound(e)) return;
    throw asProtocol(e, `couldn't remove ${name}`);
  }
}

/** Removes the folder `name` from `dir` when it's empty; leaves it, and whatever is in it, otherwise. */
export async function removeIfEmpty(dir: FsDir, name: string): Promise<void> {
  try {
    await dir.removeEntry(name);
  } catch (e) {
    if (isNotFound(e) || nameOf(e) === 'InvalidModificationError') return;
    throw asProtocol(e, `couldn't remove ${name}`);
  }
}

/** The names of the files in `dir` that match `pattern`, swap files included. */
export async function filesMatching(dir: FsDir, pattern: RegExp): Promise<string[]> {
  const names: string[] = [];
  try {
    for await (const [name, entry] of dir.entries()) if (entry.kind === 'file' && pattern.test(name)) names.push(name);
  } catch (e) {
    throw asProtocol(e, `couldn't list ${dir.name}`);
  }
  return names.sort();
}

/** Every entry of `dir` except swap files (*.crswap: the browser's writes in progress, or a crash's leftovers). */
export async function listEntries(dir: FsDir): Promise<[string, FsEntry][]> {
  const out: [string, FsEntry][] = [];
  try {
    for await (const [name, entry] of dir.entries()) if (!SWAP_FILE.test(name)) out.push([name, entry]);
  } catch (e) {
    throw asProtocol(e, `couldn't list ${dir.name}`);
  }
  return out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

/** Copies a file into `dst` as `name`, through the swap file, so the copy appears whole or not at all. The browser
 *  streams a File passed to write(), so a big PDF isn't held twice. */
export async function copyFile(src: FsFile, dst: FsDir, name: string, o?: WriteOptions): Promise<void> {
  let file: File;
  try { file = await src.getFile(); } catch (e) { throw asProtocol(e, `couldn't read ${src.name}`); }
  await writeBytes(dst, name, file, o);
}

/** True when both files exist and hold the same bytes. */
export async function sameBytes(a: FsDir, aName: string, b: FsDir, bName: string, max = Number.MAX_SAFE_INTEGER): Promise<boolean> {
  const fa = await fileOrNull(a, aName).catch(() => null), fb = await fileOrNull(b, bName).catch(() => null);
  if (!fa || !fb) return false;
  try {
    const [x, y] = [await fa.getFile(), await fb.getFile()];
    if (x.size !== y.size || x.size > max) return false;
    const [bx, by] = [new Uint8Array(await x.arrayBuffer()), new Uint8Array(await y.arrayBuffer())];
    for (let i = 0; i < bx.length; i++) if (bx[i] !== by[i]) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Moves the file `name` from `srcDir` to `dstDir` by copy then remove (a browser can't rename: ARCH-2 §6.4). Safe to
 * run again after a stop at any point (PROTOCOL.md §13.1): only the source → copy, then remove; only the target →
 * done; both → remove the source once the target holds the same bytes, else copy again first. (The copy itself is
 * atomic, but asking for the target with create makes an empty file at once, so a target that exists isn't
 * necessarily whole.) Folders aren't moved here: move their known files one by one.
 */
export async function moveEntry(srcDir: FsDir, name: string, dstDir: FsDir, dstName = name, o?: WriteOptions): Promise<void> {
  const kind = await kindOf(srcDir, name);
  if (kind === 'missing') return;
  if (kind === 'directory') throw fail('E_IO', `${name} is a folder`);
  const src = (await fileOrNull(srcDir, name))!;
  if (!(await sameBytes(srcDir, name, dstDir, dstName))) await copyFile(src, dstDir, dstName, o);
  await removeIfThere(srcDir, name);
}

// ---- Hashing ----

const hex = (buf: ArrayBuffer): string => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');

/** Lowercase hex SHA-256. */
export async function sha256(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  return hex(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>));
}

/** A file's size and modification time: what the poller compares. */
export interface Stamp { size: number; mtime: number }
export const sameStamp = (a: Stamp | null, b: Stamp | null): boolean =>
  a === b || (a !== null && b !== null && a.size === b.size && a.mtime === b.mtime);

export async function stampOf(dir: FsDir, name: string): Promise<Stamp | null> {
  const f = await fileOrNull(dir, name).catch(() => null);
  if (!f) return null;
  try {
    const file = await f.getFile();
    return { size: file.size, mtime: file.lastModified };
  } catch {
    return null;
  }
}
