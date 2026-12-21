// The Node real-disk shim (ARCH-2 §16.1): the File System Access subset of contracts.ts over node:fs, with Chrome's
// behaviour where BrowserHost depends on it:
// - createWritable() writes <name>.crswap (a second writer at the same time gets <name>.1.crswap, …) and close() puts
//   it in place with one rename, so readers see the old file until then; abort() removes the swap file;
// - errors are DOMExceptions with Chrome's names (NotFoundError, TypeMismatchError, InvalidModificationError,
//   NotAllowedError, NoModificationAllowedError);
// - a File from getFile() reads lazily and fails with NotReadableError once the file has changed under it.
// Faults can be switched on to stand in for Windows ("file in use" on close) or a lost permission.
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { FsDir, FsEntry, FsFile, FsMode, FsPermission, FsWritable } from '../../src/host/browser/contracts.ts';

/** Shared by every handle made from one root: permissions and faults the test controls. */
export interface DiskControl {
  /** The permission every handle reports (default 'granted'). requestPermission answers `onRequest`. */
  permission: FsPermission;
  onRequest: FsPermission;
  /** The next N close() calls fail as Windows "file in use" does; the swap file stays until abort(). */
  closeFailures: number;
  /** Every operation fails with NotAllowedError (access taken away). */
  revoked: boolean;
  /** Counts of what ran, for tests. */
  stats: { closes: number; writes: number; removes: number };
}

const dom = (name: string, message: string) => new DOMException(message, name);

function checkName(name: string): void {
  if (name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\\') || name.includes('\0')) {
    throw new TypeError(`Name is not allowed: ${JSON.stringify(name)}`);
  }
}

function statOrNull(p: string): fs.Stats | null {
  try { return fs.statSync(p); } catch { return null; }
}

/** A lazily read File: size and lastModified now, bytes when asked, refused once the file has changed. */
class DiskBlobFile {
  readonly name: string;
  readonly size: number;
  readonly lastModified: number;
  readonly type: string;
  readonly webkitRelativePath = '';
  readonly #path: string;
  readonly #mtimeNs: bigint;

  constructor(p: string, st: fs.BigIntStats) {
    this.#path = p;
    this.name = path.basename(p);
    this.size = Number(st.size);
    this.lastModified = Math.floor(Number(st.mtimeMs));
    this.#mtimeNs = st.mtimeNs;
    this.type = this.name.toLowerCase().endsWith('.pdf') ? 'application/pdf' : '';
  }

  #check(): void {
    const st = (() => { try { return fs.statSync(this.#path, { bigint: true }); } catch { return null; } })();
    if (!st) throw dom('NotFoundError', 'A requested file or directory could not be found.');
    if (st.mtimeNs !== this.#mtimeNs || Number(st.size) !== this.size) {
      throw dom('NotReadableError', 'The requested file could not be read, typically due to permission problems that have occurred after a reference to a file was acquired.');
    }
  }

  async arrayBuffer(): Promise<ArrayBuffer> {
    this.#check();
    const buf = await fs.promises.readFile(this.#path);
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
  }
  async bytes(): Promise<Uint8Array> { return new Uint8Array(await this.arrayBuffer()); }
  async text(): Promise<string> { return new TextDecoder().decode(await this.arrayBuffer()); }
}

async function bytesOf(data: Uint8Array | Blob | string): Promise<Uint8Array> {
  if (typeof data === 'string') return new TextEncoder().encode(data);
  if (data instanceof Uint8Array) return data;
  return new Uint8Array(await (data as Blob).arrayBuffer());
}

abstract class DiskEntry {
  readonly path: string;
  readonly name: string;
  readonly control: DiskControl;
  constructor(p: string, control: DiskControl) {
    this.path = p;
    this.name = path.basename(p);
    this.control = control;
  }
  protected guard(): void {
    if (this.control.revoked) throw dom('NotAllowedError', 'The request is not allowed by the user agent or the platform in the current context.');
  }
  async isSameEntry(other: FsEntry): Promise<boolean> {
    return other instanceof DiskEntry && (other as DiskEntry).path === this.path && other.kind === (this as unknown as FsEntry).kind;
  }
  async queryPermission(_o: { mode: FsMode }): Promise<FsPermission> { return this.control.revoked ? 'denied' : this.control.permission; }
  async requestPermission(_o: { mode: FsMode }): Promise<FsPermission> {
    if (this.control.permission !== 'granted') this.control.permission = this.control.onRequest;
    return this.control.permission;
  }
}

class DiskWritable implements FsWritable {
  readonly #target: string;
  readonly #swap: string;
  readonly #control: DiskControl;
  #done = false;
  constructor(target: string, swap: string, control: DiskControl) {
    this.#target = target;
    this.#swap = swap;
    this.#control = control;
  }
  async write(data: Uint8Array | Blob | string): Promise<void> {
    if (this.#done) throw new TypeError('The stream is closed.');
    if (this.#control.revoked) throw dom('NotAllowedError', 'The request is not allowed.');
    this.#control.stats.writes++;
    await fs.promises.appendFile(this.#swap, await bytesOf(data));
  }
  async close(): Promise<void> {
    if (this.#done) throw new TypeError('The stream is closed.');
    if (this.#control.revoked) throw dom('NotAllowedError', 'The request is not allowed.');
    if (this.#control.closeFailures > 0) {
      this.#control.closeFailures--;
      throw dom('NoModificationAllowedError', 'The object can not be modified in this way (the file is in use).');
    }
    this.#done = true;
    this.#control.stats.closes++;
    await fs.promises.rename(this.#swap, this.#target);
  }
  async abort(): Promise<void> {
    this.#done = true;
    await fs.promises.rm(this.#swap, { force: true });
  }
}

export class DiskFile extends DiskEntry implements FsFile {
  readonly kind = 'file' as const;
  async getFile(): Promise<File> {
    this.guard();
    let st: fs.BigIntStats;
    try { st = fs.statSync(this.path, { bigint: true }); } catch {
      throw dom('NotFoundError', 'A requested file or directory could not be found.');
    }
    if (!st.isFile()) throw dom('TypeMismatchError', 'The path supplied exists, but was not an entry of requested type.');
    return new DiskBlobFile(this.path, st) as unknown as File;
  }
  async createWritable(o?: { keepExistingData?: boolean }): Promise<FsWritable> {
    this.guard();
    if (!statOrNull(path.dirname(this.path))) throw dom('NotFoundError', 'A requested file or directory could not be found.');
    let swap = `${this.path}.crswap`;
    for (let i = 1; fs.existsSync(swap); i++) swap = `${this.path}.${i}.crswap`;
    if (o?.keepExistingData && fs.existsSync(this.path)) fs.copyFileSync(this.path, swap);
    else fs.writeFileSync(swap, new Uint8Array(0));
    return new DiskWritable(this.path, swap, this.control);
  }
}

export class DiskDir extends DiskEntry implements FsDir {
  readonly kind = 'directory' as const;

  #child(name: string): string {
    checkName(name);
    return path.join(this.path, name);
  }
  #exists(): void {
    const st = statOrNull(this.path);
    if (!st || !st.isDirectory()) throw dom('NotFoundError', 'A requested file or directory could not be found.');
  }

  async getFileHandle(name: string, o?: { create?: boolean }): Promise<FsFile> {
    this.guard();
    const p = this.#child(name);
    this.#exists();
    const st = statOrNull(p);
    if (st?.isDirectory()) throw dom('TypeMismatchError', 'The path supplied exists, but was not an entry of requested type.');
    if (!st) {
      if (!o?.create) throw dom('NotFoundError', 'A requested file or directory could not be found.');
      fs.writeFileSync(p, new Uint8Array(0), { flag: 'wx' });
    }
    return new DiskFile(p, this.control);
  }

  async getDirectoryHandle(name: string, o?: { create?: boolean }): Promise<FsDir> {
    this.guard();
    const p = this.#child(name);
    this.#exists();
    const st = statOrNull(p);
    if (st && !st.isDirectory()) throw dom('TypeMismatchError', 'The path supplied exists, but was not an entry of requested type.');
    if (!st) {
      if (!o?.create) throw dom('NotFoundError', 'A requested file or directory could not be found.');
      fs.mkdirSync(p);
    }
    return new DiskDir(p, this.control);
  }

  async removeEntry(name: string, o?: { recursive?: boolean }): Promise<void> {
    this.guard();
    const p = this.#child(name);
    const st = statOrNull(p);
    if (!st) throw dom('NotFoundError', 'A requested file or directory could not be found.');
    this.control.stats.removes++;
    if (st.isDirectory()) {
      if (!o?.recursive && fs.readdirSync(p).length > 0) {
        throw dom('InvalidModificationError', 'The object can not be modified in this way.');
      }
      fs.rmSync(p, { recursive: true, force: true });
    } else {
      fs.rmSync(p, { force: true });
    }
  }

  async *entries(): AsyncIterableIterator<[string, FsEntry]> {
    this.guard();
    this.#exists();
    for (const name of fs.readdirSync(this.path).sort()) {
      const p = path.join(this.path, name);
      const st = statOrNull(p);
      if (!st) continue;
      yield [name, st.isDirectory() ? new DiskDir(p, this.control) : new DiskFile(p, this.control)];
    }
  }

  async resolve(other: FsEntry): Promise<string[] | null> {
    if (!(other instanceof DiskEntry)) return null;
    const rel = path.relative(this.path, other.path);
    if (rel === '') return [];
    if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
    return rel.split(path.sep);
  }
}

/** A root handle on a real folder (made if needed), and the controls shared by every handle under it. */
export function diskRoot(folder: string, control: Partial<DiskControl> = {}): DiskDir {
  fs.mkdirSync(folder, { recursive: true });
  const c: DiskControl = {
    permission: 'granted', onRequest: 'granted', closeFailures: 0, revoked: false,
    stats: { closes: 0, writes: 0, removes: 0 }, ...control,
  };
  return new DiskDir(path.resolve(folder), c);
}

/** A handle on a file inside a root made by diskRoot (as a picker would give). */
export function diskFile(root: DiskDir, ...names: string[]): DiskFile {
  return new DiskFile(path.join(root.path, ...names), root.control);
}

/** A handle on a folder inside a root, sharing its controls. */
export function diskDir(root: DiskDir, ...names: string[]): DiskDir {
  return new DiskDir(path.join(root.path, ...names), root.control);
}
